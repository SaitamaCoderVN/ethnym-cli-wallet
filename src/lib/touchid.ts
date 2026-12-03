import { WalletError } from './errors'

// Touch ID on macOS, through ETHnym.app, a small Swift helper
// (native/macos/touchid.swift, run by touchid-helper.ts). A Touch ID link
// (touchid-link.ts) uses its Secure Enclave key agreement to decrypt a wallet's
// password; the ethnym agent uses its approval prompt before signing
// (`ethnym settings confirm --style touchid`).
//
// The helper is a separate process, so the event loop keeps going (the CLI's
// spinner, the agent's other requests) while macOS waits for a finger.

/** How long Touch ID waits for a finger before giving up. */
export const TOUCHID_TIMEOUT_SECONDS = 120

/** The helper's result codes. Keep them in sync with native/macos/touchid.swift. */
export const TOUCHID_RESULT = {
  OK: 1,
  FAILED: -1,
  CANCELLED: -2,
  TIMED_OUT: -3,
  UNAVAILABLE: -4,
  LOCKED_OUT: -5,
  NOT_INTERACTIVE: -6,
  KEY_INVALID: -7,
  BAD_INPUT: -8,
  OTHER: -9,
} as const

/**
 * What the helper does. Prompts end when `signal` aborts: the helper closes
 * them and answers TIMED_OUT. Tests swap in a stand-in with setTouchIdBackend().
 */
export type TouchIdBackend = {
  /** Throws when the helper can't run. */
  capabilities(): Promise<number>
  createKey(allowPassword: boolean): Promise<{ code: number; handle?: Uint8Array; publicKey?: Uint8Array }>
  agree(
    request: { handle: Uint8Array; peer: Uint8Array; allowPassword: boolean; reason: string },
    signal: AbortSignal,
  ): Promise<{ code: number; secret?: Uint8Array }>
  approve(reason: string, signal: AbortSignal): Promise<number>
}

let backend: Promise<TouchIdBackend | undefined> | undefined

/** For tests: a stand-in for the Secure Enclave, or undefined to use the real helper again. */
export function setTouchIdBackend(stand: TouchIdBackend | undefined): void {
  backend = stand ? Promise.resolve(stand) : undefined
}

function loadBackend(): Promise<TouchIdBackend | undefined> {
  backend ??= import('./touchid-helper').then((m) => m.touchIdHelper())
  return backend
}

export type TouchIdStatus = {
  /** Whether a Touch ID link can be made: a Secure Enclave, and Touch ID ready. */
  available: boolean
  secureEnclave: boolean
  touchId: 'ready' | 'not-enrolled' | 'locked' | 'unavailable' | 'none'
  /** Whether Touch ID, an Apple Watch or the Mac's login password can approve something. */
  deviceOwner: boolean
  /** Why Touch ID can't be used, when it can't. */
  reason?: string
}

const TOUCHID_STATE: Record<Exclude<TouchIdStatus['touchId'], 'ready'>, string> = {
  'not-enrolled': 'No fingerprints are enrolled (System Settings › Touch ID & Password)',
  locked: 'Touch ID is locked after too many failed tries: lock the Mac and log in with your password to turn it back on',
  unavailable: "Touch ID isn't available right now: is the lid closed?",
  none: 'This Mac has no Touch ID sensor',
}

export async function touchIdStatus(): Promise<TouchIdStatus> {
  const b = await loadBackend()
  if (!b) {
    return {
      available: false,
      secureEnclave: false,
      touchId: 'none',
      deviceOwner: false,
      reason:
        process.platform === 'darwin'
          ? 'The Touch ID helper is missing from this build (from source, run `bun run build:native`)'
          : 'Touch ID is macOS only',
    }
  }
  let bits: number
  try {
    bits = await b.capabilities()
  } catch (error) {
    return { available: false, secureEnclave: false, touchId: 'none', deviceOwner: false, reason: `The Touch ID helper didn't run: ${(error as Error).message}` }
  }
  const secureEnclave = (bits & 1) !== 0
  const touchId: TouchIdStatus['touchId'] = bits & 2 ? 'ready' : bits & 16 ? 'locked' : bits & 32 ? 'not-enrolled' : bits & 4 ? 'unavailable' : 'none'
  const reason = !secureEnclave ? 'This Mac has no Secure Enclave' : touchId === 'ready' ? undefined : TOUCHID_STATE[touchId]
  return { available: secureEnclave && touchId === 'ready', secureEnclave, touchId, deviceOwner: (bits & 8) !== 0, ...(reason && { reason }) }
}

/** The helper, or TOUCHID_UNAVAILABLE. */
async function requireBackend(): Promise<TouchIdBackend> {
  const b = await loadBackend()
  if (!b) throw new WalletError('TOUCHID_UNAVAILABLE', (await touchIdStatus()).reason ?? "Touch ID isn't available")
  return b
}

/** Fails unless a new Touch ID link can be made here. */
export async function requireTouchId({ allowPassword }: { allowPassword: boolean }): Promise<void> {
  const status = await touchIdStatus()
  if (!status.secureEnclave || !(status.touchId === 'ready' || (allowPassword && status.deviceOwner))) {
    throw new WalletError('TOUCHID_UNAVAILABLE', status.reason ?? "Touch ID isn't available", {
      hint: 'Unlock with the password, or link an SSH key with `ethnym ssh link`.',
    })
  }
}

/** The error for a helper result. */
export function touchIdError(code: number): WalletError {
  switch (code) {
    case TOUCHID_RESULT.CANCELLED:
      return new WalletError('TOUCHID_CANCELLED', 'Touch ID was cancelled')
    case TOUCHID_RESULT.FAILED:
      return new WalletError('TOUCHID_CANCELLED', "Touch ID didn't recognize the fingerprint")
    case TOUCHID_RESULT.TIMED_OUT:
      return new WalletError('TOUCHID_TIMEOUT', `Nobody answered Touch ID within ${TOUCHID_TIMEOUT_SECONDS / 60} minutes`)
    case TOUCHID_RESULT.LOCKED_OUT:
      return new WalletError('TOUCHID_UNAVAILABLE', 'Touch ID is locked after too many failed tries', {
        hint: 'Lock the Mac and log in with your password to turn it back on.',
      })
    case TOUCHID_RESULT.NOT_INTERACTIVE:
      return new WalletError('TOUCHID_UNAVAILABLE', "Touch ID can't ask here: nobody is logged in at this Mac's screen", {
        hint: 'Over SSH, use the password or an ssh-agent link.',
      })
    case TOUCHID_RESULT.KEY_INVALID:
      return new WalletError('TOUCHID_LINK_BROKEN', 'This Touch ID link no longer works', {
        hint: 'Fingerprints were added or removed since it was made, or it was made on another Mac. Link again with `ethnym touchid link`.',
      })
    case TOUCHID_RESULT.UNAVAILABLE:
      return new WalletError('TOUCHID_UNAVAILABLE', "Touch ID isn't available right now", {
        hint: 'Is the lid closed, or were all fingerprints removed?',
      })
    default:
      return new WalletError('TOUCHID_UNAVAILABLE', `Touch ID failed (code ${code})`)
  }
}

/** Runs a prompt, closing it after `timeoutMs`. */
async function withTimeout<T>(timeoutMs: number, run: (signal: AbortSignal) => Promise<T>): Promise<T> {
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), timeoutMs)
  try {
    return await run(controller.signal)
  } finally {
    clearTimeout(timer)
  }
}

/**
 * Key agreement with a Secure Enclave key, which needs Touch ID: macOS shows
 * "ETHnym is trying to <reason>." Returns the 32-byte shared secret.
 */
export async function touchIdAgree(
  handle: Uint8Array,
  peerPublicKey: Uint8Array,
  { allowPassword, reason, timeoutMs = TOUCHID_TIMEOUT_SECONDS * 1000 }: { allowPassword: boolean; reason: string; timeoutMs?: number },
): Promise<Uint8Array<ArrayBuffer>> {
  const b = await requireBackend()
  const { code, secret } = await withTimeout(timeoutMs, (signal) => b.agree({ handle, peer: peerPublicKey, allowPassword, reason }, signal))
  if (code !== TOUCHID_RESULT.OK || secret?.length !== 32) throw touchIdError(code)
  return new Uint8Array(secret)
}

/** A new Secure Enclave key for a link. Nobody is asked anything. */
export async function createTouchIdKey(allowPassword: boolean): Promise<{ handle: Uint8Array; publicKey: Uint8Array }> {
  const b = await requireBackend()
  const { code, handle, publicKey } = await b.createKey(allowPassword)
  if (code !== TOUCHID_RESULT.OK || !handle || !publicKey) throw touchIdError(code)
  return { handle, publicKey }
}

/**
 * Asks the person at the Mac to approve something with Touch ID, an Apple
 * Watch or the login password: "ETHnym is trying to <reason>." Throws when
 * macOS can't ask (TOUCHID_UNAVAILABLE).
 */
export async function touchIdApprove(
  reason: string,
  { timeoutMs = TOUCHID_TIMEOUT_SECONDS * 1000 }: { timeoutMs?: number } = {},
): Promise<'approved' | 'cancelled' | 'timeout'> {
  const b = await requireBackend()
  const code = await withTimeout(timeoutMs, (signal) => b.approve(reason, signal))
  if (code === TOUCHID_RESULT.OK) return 'approved'
  if (code === TOUCHID_RESULT.CANCELLED || code === TOUCHID_RESULT.FAILED) return 'cancelled'
  if (code === TOUCHID_RESULT.TIMED_OUT) return 'timeout'
  throw touchIdError(code)
}
