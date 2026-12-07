import { type Hex, hexToBytes, size, stringToHex } from 'viem'
import { WalletError } from './errors'

// A message sent with the native currency (ETH on most chains): UTF-8 text as
// the transaction's data, public on-chain for good. A contract would read it
// as a call (its first four bytes pick a function), so messages only go to
// addresses without code. Token and NFT sends don't carry one.

export const MESSAGE_MAX_BYTES = 1024

/** Said wherever a message is about to be sent. */
export const PUBLIC_MESSAGE = 'Anyone can read the message, on-chain, for good.'

/**
 * What a message can't hold: control characters (Unicode's Cc, U+0000 to U+001F
 * and U+007F to U+009F; new lines and tabs are fine), line separators, and the
 * characters that reorder or hide text, which could make a description read
 * differently from what's signed.
 */
const UNSAFE = /(?![\t\n])[\p{Cc}\u200e\u200f\u2028-\u202e\u2066-\u2069\ufeff]/u

/** UNSAFE, and new lines and tabs too: what can't be in text shown on one line. */
const UNSAFE_INLINE = /[\p{Cc}\u200e\u200f\u2028-\u202e\u2066-\u2069\ufeff]/u

/**
 * Text from outside ethnym (a contract, a clear-signing description, a token's
 * name), as descriptions show it: each character UNSAFE_INLINE names becomes a
 * visible escape (\u202e), so the text can't redraw the screen, start a new
 * line or reorder what is read.
 */
export function printable(text: string): string {
  return text.replace(new RegExp(UNSAFE_INLINE, 'gu'), (c) => `\\u${(c.codePointAt(0) ?? 0).toString(16).padStart(4, '0')}`)
}

/** Whether text shows on one line as it is: printable(text) wouldn't change it. */
export function isPrintable(text: string): boolean {
  return !UNSAFE_INLINE.test(text)
}

/** A message's bytes, or undefined for none (empty or blank). Throws INVALID_INPUT when it can't be sent. */
export function encodeMessage(text: string | undefined): Hex | undefined {
  if (text === undefined || text.trim() === '') return undefined
  if (UNSAFE.test(text)) {
    throw new WalletError('INVALID_INPUT', "A message can hold text, new lines and tabs, but not control characters or ones that reorder text")
  }
  const bytes = stringToHex(text)
  if (size(bytes) > MESSAGE_MAX_BYTES) {
    throw new WalletError('INVALID_INPUT', `The message is ${size(bytes)} bytes, and the most is ${MESSAGE_MAX_BYTES}`, { hint: 'Shorten it.' })
  }
  return bytes
}

/** Bytes read as a message: UTF-8 text a message could hold, or undefined when they aren't. */
export function decodeMessage(data: Hex): string | undefined {
  if (data === '0x' || size(data) > MESSAGE_MAX_BYTES) return undefined
  let text: string
  try {
    text = new TextDecoder('utf-8', { fatal: true }).decode(hexToBytes(data))
  } catch {
    return undefined
  }
  return text.trim() === '' || UNSAFE.test(text) ? undefined : text
}

/** A message as descriptions show it: quoted, with new lines as \n, on one line. */
export function quoted(text: string): string {
  return JSON.stringify(text)
}

/**
 * The least gas a native send carrying `message` can take: 21,000, plus the
 * calldata floor (EIP-7623: 10 per zero byte and 40 per other byte), which is
 * more than the standard 4 and 16 when nothing runs. For offline sends, where
 * the network can't estimate it.
 */
export function messageSendGas(message: Hex): bigint {
  let gas = 21_000n
  for (const byte of hexToBytes(message)) gas += byte === 0 ? 10n : 40n
  return gas
}
