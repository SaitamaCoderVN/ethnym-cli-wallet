// Touch ID for ethnym, as plain C functions for bun:ffi (src/lib/touchid-native.ts).
//
// It does two things:
// - Key agreement (ECDH) with a Secure Enclave key that only works after
//   Touch ID. That's how a Touch ID link decrypts a wallet's password: the key
//   never leaves the Secure Enclave, which won't use it without a finger (or,
//   if the link allows it, the Mac's login password).
// - An approval prompt for the ethnym agent, with the transaction as its text.
//
// Both wait for a person, so they run as jobs: *_start returns a job id at
// once, and JavaScript polls ethnym_touchid_poll, so its event loop never blocks.
//
// Build with `bun run build:native` (scripts/build-native.ts).

import CryptoKit
import Foundation
import LocalAuthentication
import Security

// Result codes. Keep them in sync with src/lib/touchid.ts.
let PENDING: Int32 = 0
let OK: Int32 = 1
let FAILED: Int32 = -1
let CANCELLED: Int32 = -2
let TIMED_OUT: Int32 = -3
let UNAVAILABLE: Int32 = -4
let LOCKED_OUT: Int32 = -5
let NOT_INTERACTIVE: Int32 = -6
let KEY_INVALID: Int32 = -7
let BAD_INPUT: Int32 = -8
let OTHER: Int32 = -9

final class Job: @unchecked Sendable {
  let context = LAContext()
  var result = PENDING
  var output = Data()
}

let lock = NSLock()
nonisolated(unsafe) var jobs: [Int32: Job] = [:]
nonisolated(unsafe) var nextJob: Int32 = 1

func newJob() -> (Int32, Job) {
  lock.lock()
  defer { lock.unlock() }
  let id = nextJob
  nextJob = nextJob == Int32.max ? 1 : nextJob + 1
  let job = Job()
  jobs[id] = job
  return (id, job)
}

func finish(_ job: Job, _ result: Int32, _ output: Data = Data()) {
  lock.lock()
  defer { lock.unlock() }
  job.output = output
  job.result = result
}

/// Touch ID only (and only the fingerprints enrolled now), or Touch ID, an
/// Apple Watch or the Mac's login password.
func accessControl(_ allowPassword: Int32) -> SecAccessControl? {
  let flags: SecAccessControlCreateFlags =
    allowPassword != 0 ? [.privateKeyUsage, .userPresence] : [.privateKeyUsage, .biometryCurrentSet]
  return SecAccessControlCreateWithFlags(nil, kSecAttrAccessibleWhenUnlockedThisDeviceOnly, flags, nil)
}

/// LocalAuthentication's error codes, as raw values: some cases need a newer
/// macOS than the one this library targets.
func code(for error: Error?) -> Int32 {
  guard let error = error as NSError?, error.domain == LAErrorDomain else { return OTHER }
  switch error.code {
  case -2, -3, -4: return CANCELLED  // userCancel, userFallback, systemCancel
  case -9, -10: return TIMED_OUT  // appCancel, invalidContext: ethnym_touchid_cancel
  case -1: return FAILED  // authenticationFailed
  case -8: return LOCKED_OUT  // biometryLockout
  case -5, -6, -7, -11, -12, -13: return UNAVAILABLE  // no passcode, no biometry, not enrolled, no watch, not paired, disconnected
  case -1004: return NOT_INTERACTIVE  // no one at the screen (over SSH, say)
  default: return OTHER
  }
}

/// What this Mac can do, as bits: 1 Secure Enclave, 2 Touch ID ready, 4 a
/// Touch ID sensor (ready or not), 8 Touch ID, a watch or the password,
/// 16 Touch ID locked after failed tries, 32 no fingerprints enrolled.
@_cdecl("ethnym_touchid_capabilities")
public func ethnym_touchid_capabilities() -> Int32 {
  var bits: Int32 = 0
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

/// Creates a Secure Enclave key for key agreement. Writes its handle (an
/// encrypted blob only this Mac's Secure Enclave can use) and its public key
/// (65 bytes, uncompressed). Nobody is asked anything.
@_cdecl("ethnym_touchid_create_key")
public func ethnym_touchid_create_key(
  _ allowPassword: Int32,
  _ handleOut: UnsafeMutablePointer<UInt8>?,
  _ handleCapacity: Int32,
  _ handleLength: UnsafeMutablePointer<Int32>?,
  _ publicKeyOut: UnsafeMutablePointer<UInt8>?
) -> Int32 {
  guard let handleOut, let handleLength, let publicKeyOut else { return BAD_INPUT }
  guard SecureEnclave.isAvailable else { return UNAVAILABLE }
  guard let access = accessControl(allowPassword) else { return OTHER }
  do {
    let key = try SecureEnclave.P256.KeyAgreement.PrivateKey(accessControl: access)
    let handle = key.dataRepresentation
    let publicKey = key.publicKey.x963Representation
    guard handle.count <= Int(handleCapacity), publicKey.count == 65 else { return BAD_INPUT }
    handle.copyBytes(to: handleOut, count: handle.count)
    publicKey.copyBytes(to: publicKeyOut, count: 65)
    handleLength.pointee = Int32(handle.count)
    return OK
  } catch {
    return UNAVAILABLE
  }
}

/// Starts key agreement between a Secure Enclave key and a public key, which
/// shows Touch ID with `reason` ("ethnym is trying to <reason>."). The job's
/// output is the 32-byte shared secret (the x coordinate, as WebCrypto's ECDH).
@_cdecl("ethnym_touchid_agree_start")
public func ethnym_touchid_agree_start(
  _ handle: UnsafePointer<UInt8>?,
  _ handleLength: Int32,
  _ peer: UnsafePointer<UInt8>?,
  _ peerLength: Int32,
  _ allowPassword: Int32,
  _ reason: UnsafePointer<CChar>?
) -> Int32 {
  guard let handle, let peer, let reason, handleLength > 0, peerLength == 65 else { return BAD_INPUT }
  guard let access = accessControl(allowPassword) else { return OTHER }
  let handleData = Data(bytes: handle, count: Int(handleLength))
  guard let peerKey = try? P256.KeyAgreement.PublicKey(x963Representation: Data(bytes: peer, count: 65)) else { return BAD_INPUT }
  // A handle from another Mac, or a key the Secure Enclave dropped: fail before asking for a finger.
  guard (try? SecureEnclave.P256.KeyAgreement.PrivateKey(dataRepresentation: handleData)) != nil else { return KEY_INVALID }
  let (id, job) = newJob()
  job.context.evaluateAccessControl(access, operation: .useKeyKeyExchange, localizedReason: String(cString: reason)) { ok, error in
    guard ok else { return finish(job, code(for: error)) }
    do {
      let key = try SecureEnclave.P256.KeyAgreement.PrivateKey(dataRepresentation: handleData, authenticationContext: job.context)
      let secret = try key.sharedSecretFromKeyAgreement(with: peerKey)
      finish(job, OK, secret.withUnsafeBytes { Data($0) })
    } catch {
      // Authenticated, yet the key refused: fingerprints were added or removed since it was made.
      finish(job, KEY_INVALID)
    }
  }
  return id
}

/// Starts an approval prompt: Touch ID, an Apple Watch, or the Mac's password.
@_cdecl("ethnym_touchid_approve_start")
public func ethnym_touchid_approve_start(_ reason: UnsafePointer<CChar>?) -> Int32 {
  guard let reason else { return BAD_INPUT }
  let (id, job) = newJob()
  job.context.evaluatePolicy(.deviceOwnerAuthentication, localizedReason: String(cString: reason)) { ok, error in
    finish(job, ok ? OK : code(for: error))
  }
  return id
}

/// PENDING while the person hasn't answered. Otherwise the job's result, with
/// its output copied to `out`, and the job is gone.
@_cdecl("ethnym_touchid_poll")
public func ethnym_touchid_poll(_ id: Int32, _ out: UnsafeMutablePointer<UInt8>?, _ capacity: Int32) -> Int32 {
  lock.lock()
  defer { lock.unlock() }
  guard let job = jobs[id] else { return BAD_INPUT }
  if job.result == PENDING { return PENDING }
  jobs[id] = nil
  defer { job.output.resetBytes(in: 0..<job.output.count) }
  if job.result == OK && !job.output.isEmpty {
    guard let out, job.output.count <= Int(capacity) else { return BAD_INPUT }
    job.output.copyBytes(to: out, count: job.output.count)
  }
  return job.result
}

/// Closes a job's prompt. The job then ends with TIMED_OUT.
@_cdecl("ethnym_touchid_cancel")
public func ethnym_touchid_cancel(_ id: Int32) {
  lock.lock()
  let job = jobs[id]
  lock.unlock()
  job?.context.invalidate()
}
