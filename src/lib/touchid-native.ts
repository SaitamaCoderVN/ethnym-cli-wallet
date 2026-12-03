import { dlopen, FFIType } from 'bun:ffi'
import type { TouchIdBackend } from './touchid'
import libraryPath from './touchid-library'

// bun:ffi bindings for native/macos/touchid.swift. TypedArrays go in as
// pointers; the library copies what it needs before returning.

const symbols = {
  ethnym_touchid_capabilities: { args: [], returns: FFIType.i32 },
  ethnym_touchid_create_key: { args: [FFIType.i32, FFIType.ptr, FFIType.i32, FFIType.ptr, FFIType.ptr], returns: FFIType.i32 },
  ethnym_touchid_agree_start: {
    args: [FFIType.ptr, FFIType.i32, FFIType.ptr, FFIType.i32, FFIType.i32, FFIType.ptr],
    returns: FFIType.i32,
  },
  ethnym_touchid_approve_start: { args: [FFIType.ptr], returns: FFIType.i32 },
  ethnym_touchid_poll: { args: [FFIType.i32, FFIType.ptr, FFIType.i32], returns: FFIType.i32 },
  ethnym_touchid_cancel: { args: [FFIType.i32], returns: FFIType.void },
} as const

/** A Secure Enclave key handle is a few hundred bytes. */
const HANDLE_CAPACITY = 4096

const cString = (text: string) => Buffer.from(`${text}\0`, 'utf8')

/** The library, or undefined when it isn't there (not macOS, or not built when running from source). */
export function loadTouchIdLibrary(): TouchIdBackend | undefined {
  if (process.platform !== 'darwin' || !libraryPath) return undefined
  let s: ReturnType<typeof dlopen<typeof symbols>>['symbols']
  try {
    s = dlopen(libraryPath, symbols).symbols
  } catch {
    return undefined
  }
  return {
    capabilities: () => s.ethnym_touchid_capabilities(),
    async createKey(allowPassword) {
      const handle = new Uint8Array(HANDLE_CAPACITY)
      const length = new Int32Array(1)
      const publicKey = new Uint8Array(65)
      const code = s.ethnym_touchid_create_key(allowPassword ? 1 : 0, handle, HANDLE_CAPACITY, length, publicKey)
      return code === 1 ? { code, handle: handle.slice(0, length[0]), publicKey } : { code }
    },
    startAgree: (handle, peer, allowPassword, reason) =>
      s.ethnym_touchid_agree_start(handle, handle.length, peer, peer.length, allowPassword ? 1 : 0, cString(reason)),
    startApprove: (reason) => s.ethnym_touchid_approve_start(cString(reason)),
    poll: (job, out) => s.ethnym_touchid_poll(job, out, out.length),
    cancel: (job) => s.ethnym_touchid_cancel(job),
  }
}
