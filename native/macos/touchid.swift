// ETHnym's Touch ID helper: the executable inside ETHnym.app, which
// src/lib/touchid-helper.ts runs once per operation. macOS names the app that
// asks for Touch ID after the asking process's bundle, so living in ETHnym.app
// is what puts "ETHnym" and its logo on the prompt.
//
//   ethnym-touchid capabilities            what this Mac can do
//   ethnym-touchid create-key              a new Secure Enclave key (asks nothing)
//   ethnym-touchid agree                   ECDH with a Secure Enclave key, after Touch ID
//   ethnym-touchid approve                 a yes/no prompt for the ethnym agent
//
// Input is one JSON object on stdin, the reply one JSON object on stdout, with
// binary values in base64. SIGTERM closes an open prompt (TIMED_OUT).
//
// A Touch ID link decrypts a wallet's password with the agree result: the key
// never leaves the Secure Enclave, which won't use it without a finger (or, if
// the link allows it, the Mac's login password).
//
// Build with `bun run build:native` (scripts/build-native.ts).

import CryptoKit
import Foundation
import LocalAuthentication
import Security

// Result codes. Keep them in sync with src/lib/touchid.ts.
let OK = 1
let FAILED = -1
let CANCELLED = -2
let TIMED_OUT = -3
let UNAVAILABLE = -4
let LOCKED_OUT = -5
let NOT_INTERACTIVE = -6
let KEY_INVALID = -7
let BAD_INPUT = -8
let OTHER = -9

func reply(_ object: [String: Any]) -> Never {
  var data = (try? JSONSerialization.data(withJSONObject: object)) ?? Data("{\"code\":-9}".utf8)
  data.append(0x0A)
  FileHandle.standardOutput.write(data)
  exit(0)
}

func input() -> [String: Any] {
  let data = FileHandle.standardInput.readDataToEndOfFile()
  return ((try? JSONSerialization.jsonObject(with: data)) as? [String: Any]) ?? [:]
}

func bytes(_ value: Any?) -> Data? {
  (value as? String).flatMap { Data(base64Encoded: $0) }
}

/// Touch ID only (and only the fingerprints enrolled now), or Touch ID, an
/// Apple Watch or the Mac's login password.
func accessControl(_ allowPassword: Bool) -> SecAccessControl? {
  let flags: SecAccessControlCreateFlags = allowPassword ? [.privateKeyUsage, .userPresence] : [.privateKeyUsage, .biometryCurrentSet]
  return SecAccessControlCreateWithFlags(nil, kSecAttrAccessibleWhenUnlockedThisDeviceOnly, flags, nil)
}

/// LocalAuthentication's error codes, as raw values: some cases need a newer
/// macOS than the one this helper targets.
func code(for error: Error?) -> Int {
  guard let error = error as NSError?, error.domain == LAErrorDomain else { return OTHER }
  switch error.code {
  case -2, -3, -4: return CANCELLED  // userCancel, userFallback, systemCancel
  case -9, -10: return TIMED_OUT  // appCancel, invalidContext: closed after SIGTERM
  case -1: return FAILED  // authenticationFailed
  case -8: return LOCKED_OUT  // biometryLockout
  case -5, -6, -7, -11, -12, -13: return UNAVAILABLE  // no passcode, no biometry, not enrolled, no watch, not paired, disconnected
  case -1004: return NOT_INTERACTIVE  // nobody at the screen (over SSH, say)
  default: return OTHER
  }
}

/// What this Mac can do, as bits: 1 Secure Enclave, 2 Touch ID ready, 4 a
/// Touch ID sensor (ready or not), 8 Touch ID, a watch or the password,
/// 16 Touch ID locked after failed tries, 32 no fingerprints enrolled.
func capabilities() -> Int {
  var bits = 0
  if SecureEnclave.isAvailable { bits |= 1 }
  let context = LAContext()
  var error: NSError?
  if context.canEvaluatePolicy(.deviceOwnerAuthenticationWithBiometrics, error: &error) {
    bits |= 2
  } else if let error {
    if error.code == -8 { bits |= 16 }
    if error.code == -7 { bits |= 32 }
  }
  // Set by canEvaluatePolicy, even when it fails.
  if context.biometryType == .touchID { bits |= 4 }
  if LAContext().canEvaluatePolicy(.deviceOwnerAuthentication, error: nil) { bits |= 8 }
  return bits
}

let context = LAContext()
// SIGTERM closes the prompt; the evaluation then ends with appCancel.
signal(SIGTERM, SIG_IGN)
let terminate = DispatchSource.makeSignalSource(signal: SIGTERM, queue: .main)
terminate.setEventHandler { context.invalidate() }
terminate.resume()
// So does ethnym exiting: nobody would be left to read the answer.
let parent = DispatchSource.makeProcessSource(identifier: getppid(), eventMask: .exit, queue: .main)
parent.setEventHandler { context.invalidate() }
parent.resume()

switch CommandLine.arguments.dropFirst().first ?? "" {
case "capabilities":
  reply(["code": OK, "bits": capabilities()])

case "create-key":
  // The key's handle is an encrypted blob only this Mac's Secure Enclave can
  // use; the public key is 65 bytes, uncompressed.
  let allowPassword = input()["allowPassword"] as? Bool ?? false
  guard SecureEnclave.isAvailable else { reply(["code": UNAVAILABLE]) }
  guard let access = accessControl(allowPassword),
    let key = try? SecureEnclave.P256.KeyAgreement.PrivateKey(accessControl: access)
  else { reply(["code": UNAVAILABLE]) }
  reply([
    "code": OK,
    "handle": key.dataRepresentation.base64EncodedString(),
    "publicKey": key.publicKey.x963Representation.base64EncodedString(),
  ])

case "agree":
  // Touch ID reads "ETHnym is trying to <reason>." The secret is the 32-byte
  // x coordinate, as WebCrypto's ECDH gives.
  let request = input()
  let allowPassword = request["allowPassword"] as? Bool ?? false
  guard let handle = bytes(request["handle"]), let peer = bytes(request["peer"]), let reason = request["reason"] as? String,
    let peerKey = try? P256.KeyAgreement.PublicKey(x963Representation: peer), let access = accessControl(allowPassword)
  else { reply(["code": BAD_INPUT]) }
  // A handle from another Mac, or a key the Secure Enclave dropped: fail before asking for a finger.
  guard (try? SecureEnclave.P256.KeyAgreement.PrivateKey(dataRepresentation: handle)) != nil else { reply(["code": KEY_INVALID]) }
  context.evaluateAccessControl(access, operation: .useKeyKeyExchange, localizedReason: reason) { ok, error in
    guard ok else { reply(["code": code(for: error)]) }
    do {
      let key = try SecureEnclave.P256.KeyAgreement.PrivateKey(dataRepresentation: handle, authenticationContext: context)
      let secret = try key.sharedSecretFromKeyAgreement(with: peerKey)
      reply(["code": OK, "secret": secret.withUnsafeBytes { Data($0) }.base64EncodedString()])
    } catch {
      // Authenticated, yet the key refused: fingerprints were added or removed since it was made.
      reply(["code": KEY_INVALID])
    }
  }
  dispatchMain()

case "approve":
  // Touch ID, an Apple Watch, or the Mac's password.
  guard let reason = input()["reason"] as? String else { reply(["code": BAD_INPUT]) }
  context.evaluatePolicy(.deviceOwnerAuthentication, localizedReason: reason) { ok, error in
    reply(["code": ok ? OK : code(for: error)])
  }
  dispatchMain()

default:
  reply(["code": BAD_INPUT])
}
