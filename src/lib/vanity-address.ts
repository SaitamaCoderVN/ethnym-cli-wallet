import { Bytes, Hash, Secp256k1 } from "ox";
import type { Hex } from "viem";

// Vanity addresses: random private keys tried until the address starts and/or
// ends with chosen hex characters. The result is an ordinary private-key
// wallet; nothing in its record says how the key was found.
//
// A search starts from a fresh random key k (the browser's CSPRNG) and tries k,
// k+1, k+2, …, adding the curve's generator point at each step, which is far
// cheaper than deriving every key from scratch. That's safe because k is a full
// 256-bit random number. The Profanity tool's 2022 losses came from seeding its
// search with only 32 random bits, which let attackers recompute the keys.

/** The most hex characters a pattern may have, start and end together. */
export const MAX_VANITY_LENGTH = 7;

/** Hex characters the address (after 0x) must start and end with, lowercase. */
export type VanityPattern = { prefix: string; suffix: string };

/** A typed pattern part as matched: no spaces, lowercase, and no 0x before the start. */
export function normalizeVanityPart(input: string, part: "prefix" | "suffix"): string {
  const hex = input.replace(/\s/g, "").toLowerCase();
  return part === "prefix" ? hex.replace(/^0x/, "") : hex;
}

/** Why a pattern can't be searched for, or undefined if it can. */
export function vanityError({ prefix, suffix }: VanityPattern): string | undefined {
  const bad = /[^0-9a-f]/.exec(prefix + suffix);
  if (bad) return `"${bad[0]}" isn't a hex character (0–9, a–f)`;
  const length = prefix.length + suffix.length;
  if (length === 0) return "Enter how the address starts or ends";
  if (length > MAX_VANITY_LENGTH) return `Use at most ${MAX_VANITY_LENGTH} characters in all`;
  return undefined;
}

/** How many keys a search tries on average: 16 for every character. */
export function vanityDifficulty({ prefix, suffix }: VanityPattern): number {
  return 16 ** (prefix.length + suffix.length);
}

/** Whether an address has the pattern, ignoring case. */
export function matchesVanity(address: string, { prefix, suffix }: VanityPattern): boolean {
  const hex = address.toLowerCase().replace(/^0x/, "");
  return hex.startsWith(prefix) && hex.endsWith(suffix);
}

/**
 * A test of a public key's Keccak-256 hash against the pattern. The address is
 * the hash's last 20 bytes, so its character i is a nibble of byte 12 + i / 2.
 */
function hashMatcher({ prefix, suffix }: VanityPattern): (hash: Uint8Array) => boolean {
  const checks: [position: number, nibble: number][] = [
    ...prefix.split("").map((char, i): [number, number] => [i, parseInt(char, 16)]),
    ...suffix.split("").map((char, i): [number, number] => [40 - suffix.length + i, parseInt(char, 16)]),
  ];
  return (hash) => {
    for (const [position, nibble] of checks) {
      const byte = hash[12 + (position >> 1)] ?? 0;
      if ((position & 1 ? byte & 0x0f : byte >> 4) !== nibble) return false;
    }
    return true;
  };
}

const { ProjectivePoint: Point, CURVE } = Secp256k1.noble;

/** Tries per batch: one field inversion turns this many points into addresses. */
const BATCH = 256;

/** Room left at the top of the key range so k + i never reaches the curve order. */
const HEADROOM = 1n << 64n;

/** A random starting key from the browser's CSPRNG, low enough that adding to it stays a valid key. */
export function randomVanityStart(): bigint {
  for (;;) {
    const key = Bytes.toBigInt(Bytes.random(32));
    if (key > 0n && key < CURVE.n - HEADROOM) return key;
  }
}

/** Writes a 256-bit number into `out` at `offset`, big-endian. */
function writeUint256(value: bigint, out: Uint8Array, offset: number) {
  const hex = value.toString(16).padStart(64, "0");
  for (let i = 0; i < 32; i++) out[offset + i] = parseInt(hex.slice(i * 2, i * 2 + 2), 16);
}

/**
 * Tries `count` keys from `start`: start, start + 1, … Returns the first one
 * whose address has the pattern, or undefined.
 */
export function searchVanityKeys(start: bigint, count: number, pattern: VanityPattern): bigint | undefined {
  const matches = hashMatcher(pattern);
  const publicKey = new Uint8Array(64);
  let point = Point.BASE.multiply(start);

  for (let done = 0; done < count; done += BATCH) {
    const size = Math.min(BATCH, count - done);
    const batch = [];
    for (let i = 0; i < size; i++) {
      batch.push(point);
      point = point.add(Point.BASE);
    }
    // Affine coordinates for the whole batch with a single inversion.
    const affine = Point.normalizeZ(batch);
    for (let i = 0; i < size; i++) {
      const p = affine[i]!;
      writeUint256(p.px, publicKey, 0);
      writeUint256(p.py, publicKey, 32);
      if (matches(Hash.keccak256(publicKey, { as: "Bytes" }))) return start + BigInt(done + i);
    }
  }
  return undefined;
}

/** A key from searchVanityKeys() as a 0x-prefixed private key. */
export function vanityKeyToHex(key: bigint): Hex {
  return `0x${key.toString(16).padStart(64, "0")}`;
}
