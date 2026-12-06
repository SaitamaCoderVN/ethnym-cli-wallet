import { Bytes, Hash } from "ox";
import { SLIP39_WORDS } from "@/lib/slip39-wordlist";

// SLIP-39, Shamir's secret sharing for wallet backups, the scheme Trezor uses:
// https://github.com/satoshilabs/slips/blob/master/slip-0039.md
//
// A master secret is encrypted with a passphrase and split into groups of
// word-list shares. Any `groupThreshold` groups recover it, and each group
// needs `threshold` of its shares. The master secret is the BIP-32 seed.
//
// Ported from SatoshiLabs' reference implementation, trezor/python-shamir-mnemonic
// (MIT licence, copyright 2018 Andrew R. Kozlik, 2019 SatoshiLabs), and tested
// against its vectors.json. Keep this file identical across the ETHnym apps.

const RADIX_BITS = 10;
const ID_LENGTH_BITS = 15;
const EXTENDABLE_FLAG_LENGTH_BITS = 1;
const ITERATION_EXP_LENGTH_BITS = 4;
const ID_EXP_LENGTH_WORDS = 2;
const CHECKSUM_LENGTH_WORDS = 3;
const METADATA_LENGTH_WORDS = ID_EXP_LENGTH_WORDS + 2 + CHECKSUM_LENGTH_WORDS;
const MIN_STRENGTH_BITS = 128;
const MIN_MNEMONIC_LENGTH_WORDS = METADATA_LENGTH_WORDS + Math.ceil(MIN_STRENGTH_BITS / RADIX_BITS);
const DIGEST_LENGTH_BYTES = 4;
const BASE_ITERATION_COUNT = 10000;
const ROUND_COUNT = 4;
const SECRET_INDEX = 255;
const DIGEST_INDEX = 254;
const CUSTOMIZATION_STRING_ORIG = Bytes.fromString("shamir");
const CUSTOMIZATION_STRING_EXTENDABLE = Bytes.fromString("shamir_extendable");

/** The most groups, and the most shares in a group. */
export const MAX_SHARE_COUNT = 16;

/** Shares are made with this iteration exponent, like Trezor's: 20,000 PBKDF2 rounds in all. */
export const DEFAULT_ITERATION_EXPONENT = 1;

/** A share or set of shares that can't be used. The message says why. */
export class Slip39Error extends Error {
  override name = "Slip39Error";
}

/** One share, decoded. */
export type Slip39Share = {
  /** 15 random bits shared by every share of a backup. */
  identifier: number;
  /** Whether more shares can later be made for the same backup (newer Trezor backups). */
  extendable: boolean;
  iterationExponent: number;
  /** Which group the share belongs to, from 0. */
  groupIndex: number;
  /** How many groups recover the secret. */
  groupThreshold: number;
  groupCount: number;
  /** The share's place in its group, from 0. */
  memberIndex: number;
  /** How many shares of this group recover the group's part. */
  memberThreshold: number;
  value: Uint8Array;
};

/** A group of shares: `threshold` of its `count` shares recover it. */
export type Slip39Group = { threshold: number; count: number };

/** How a backup is split: `groupThreshold` of the groups recover the secret. */
export type Slip39Scheme = { groupThreshold: number; groups: Slip39Group[] };

// ── Words ────────────────────────────────────────────────────────────────────

const WORD_INDEX = new Map(SLIP39_WORDS.map((word, index) => [word, index]));
// Every word is unique by its first four letters, so typing those is enough.
const PREFIX_INDEX = new Map(SLIP39_WORDS.map((word, index) => [word.slice(0, 4), index]));

function wordIndex(word: string): number {
  const index = WORD_INDEX.get(word) ?? (word.length >= 4 ? PREFIX_INDEX.get(word.slice(0, 4)) : undefined);
  if (index === undefined || !SLIP39_WORDS[index]!.startsWith(word)) {
    throw new Slip39Error(`"${word}" isn't a share word.`);
  }
  return index;
}

/** The words of a share as typed: lowercase, any spacing, full words or their first four letters. */
function mnemonicToIndices(mnemonic: string): number[] {
  return mnemonic.trim().toLowerCase().split(/\s+/).filter(Boolean).map(wordIndex);
}

function indicesToMnemonic(indices: number[]): string {
  return indices.map((index) => SLIP39_WORDS[index]).join(" ");
}

function intFromIndices(indices: number[]): bigint {
  let value = 0n;
  for (const index of indices) value = (value << BigInt(RADIX_BITS)) + BigInt(index);
  return value;
}

function intToIndices(value: bigint, length: number, radixBits = RADIX_BITS): number[] {
  const mask = (1n << BigInt(radixBits)) - 1n;
  return Array.from({ length }, (_, i) => Number((value >> BigInt((length - 1 - i) * radixBits)) & mask));
}

// ── RS1024 checksum ──────────────────────────────────────────────────────────

const GEN = [
  0xe0e040, 0x1c1c080, 0x3838100, 0x7070200, 0xe0e0009, 0x1c0c2412, 0x38086c24, 0x3090fc48, 0x21b1f890, 0x3f3f120,
];

function polymod(values: Iterable<number>): number {
  let chk = 1;
  for (const v of values) {
    const b = chk >>> 20;
    chk = (((chk & 0xfffff) << 10) ^ v) >>> 0;
    for (let i = 0; i < 10; i++) if ((b >>> i) & 1) chk ^= GEN[i]!;
  }
  return chk;
}

function customizationString(extendable: boolean): Uint8Array {
  return extendable ? CUSTOMIZATION_STRING_EXTENDABLE : CUSTOMIZATION_STRING_ORIG;
}

function createChecksum(data: number[], extendable: boolean): number[] {
  const value = polymod([...customizationString(extendable), ...data, 0, 0, 0]) ^ 1;
  return [2, 1, 0].map((i) => (value >>> (10 * i)) & 1023);
}

function verifyChecksum(data: number[], extendable: boolean): boolean {
  return polymod([...customizationString(extendable), ...data]) === 1;
}

// ── Shares ───────────────────────────────────────────────────────────────────

/** The first words of a share, for error messages. */
function sharePrefix(mnemonic: string): string {
  return mnemonic.trim().split(/\s+/).slice(0, ID_EXP_LENGTH_WORDS + 2).join(" ");
}

/** Decodes a share from its words. Throws a Slip39Error if they aren't a valid share. */
export function parseShare(mnemonic: string): Slip39Share {
  const data = mnemonicToIndices(mnemonic);
  if (data.length < MIN_MNEMONIC_LENGTH_WORDS) {
    throw new Slip39Error(`A share has at least ${MIN_MNEMONIC_LENGTH_WORDS} words; this has ${data.length}.`);
  }
  const paddingLength = (RADIX_BITS * (data.length - METADATA_LENGTH_WORDS)) % 16;
  if (paddingLength > 8) throw new Slip39Error(`A share can't have ${data.length} words.`);

  const idExp = Number(intFromIndices(data.slice(0, ID_EXP_LENGTH_WORDS)));
  const identifier = idExp >> (EXTENDABLE_FLAG_LENGTH_BITS + ITERATION_EXP_LENGTH_BITS);
  const extendable = ((idExp >> ITERATION_EXP_LENGTH_BITS) & 1) === 1;
  const iterationExponent = idExp & ((1 << ITERATION_EXP_LENGTH_BITS) - 1);

  if (!verifyChecksum(data, extendable)) {
    throw new Slip39Error(`The share "${sharePrefix(mnemonic)} …" has a typo: its checksum doesn't match.`);
  }

  const params = intFromIndices(data.slice(ID_EXP_LENGTH_WORDS, ID_EXP_LENGTH_WORDS + 2));
  const [groupIndex, groupThreshold, groupCount, memberIndex, memberThreshold] = intToIndices(params, 5, 4) as [
    number,
    number,
    number,
    number,
    number,
  ];
  if (groupCount < groupThreshold) {
    throw new Slip39Error(`The share "${sharePrefix(mnemonic)} …" needs more groups than it has.`);
  }

  const valueData = data.slice(ID_EXP_LENGTH_WORDS + 2, -CHECKSUM_LENGTH_WORDS);
  const valueByteCount = Math.ceil((RADIX_BITS * valueData.length - paddingLength) / 8);
  const valueInt = intFromIndices(valueData);
  if (valueInt >> BigInt(valueByteCount * 8) !== 0n) {
    throw new Slip39Error(`The share "${sharePrefix(mnemonic)} …" isn't valid: its padding is wrong.`);
  }

  return {
    identifier,
    extendable,
    iterationExponent,
    groupIndex,
    groupThreshold: groupThreshold + 1,
    groupCount: groupCount + 1,
    memberIndex,
    memberThreshold: memberThreshold + 1,
    value: Bytes.fromNumber(valueInt, { size: valueByteCount }),
  };
}

/** A share's words. */
export function shareToMnemonic(share: Slip39Share): string {
  const idExp =
    (share.identifier << (ITERATION_EXP_LENGTH_BITS + EXTENDABLE_FLAG_LENGTH_BITS)) +
    ((share.extendable ? 1 : 0) << ITERATION_EXP_LENGTH_BITS) +
    share.iterationExponent;
  let params = share.groupIndex;
  params = (params << 4) + share.groupThreshold - 1;
  params = (params << 4) + share.groupCount - 1;
  params = (params << 4) + share.memberIndex;
  params = (params << 4) + share.memberThreshold - 1;

  const valueWordCount = Math.ceil((share.value.length * 8) / RADIX_BITS);
  const data = [
    ...intToIndices(BigInt(idExp), ID_EXP_LENGTH_WORDS),
    ...intToIndices(BigInt(params), 2),
    ...intToIndices(Bytes.toBigInt(share.value), valueWordCount),
  ];
  return indicesToMnemonic([...data, ...createChecksum(data, share.extendable)]);
}

/** A share's words in full, however they were typed. Throws if they aren't a valid share. */
export function normalizeShare(mnemonic: string): string {
  return shareToMnemonic(parseShare(mnemonic));
}

// ── Shamir's secret sharing over GF(256) ─────────────────────────────────────

const [EXP_TABLE, LOG_TABLE] = (() => {
  const exp = Array.from({ length: 255 }, () => 0);
  const log = Array.from({ length: 256 }, () => 0);
  let poly = 1;
  for (let i = 0; i < 255; i++) {
    exp[i] = poly;
    log[poly] = i;
    // Multiply poly by x + 1, then reduce by x^8 + x^4 + x^3 + x + 1.
    poly = (poly << 1) ^ poly;
    if (poly & 0x100) poly ^= 0x11b;
  }
  return [exp, log];
})();

/** A nonzero byte's logarithm in GF(256). */
const gfLog = (n: number) => LOG_TABLE[n]!;

type RawShare = { x: number; data: Uint8Array };

function interpolate(shares: RawShare[], x: number): Uint8Array {
  const xs = new Set(shares.map((share) => share.x));
  if (xs.size !== shares.length) throw new Slip39Error("Two of the shares are the same share.");
  const lengths = new Set(shares.map((share) => share.data.length));
  if (lengths.size !== 1) throw new Slip39Error("The shares have different lengths.");

  const known = shares.find((share) => share.x === x);
  if (known) return known.data;

  // The logarithm of the product of (x_i - x) for every share.
  const logProduct = shares.reduce((sum, share) => sum + gfLog(share.x ^ x), 0);
  const result = new Uint8Array(shares[0]!.data.length);
  for (const share of shares) {
    // The logarithm of the Lagrange basis polynomial evaluated at x.
    const logBasis =
      (((logProduct - gfLog(share.x ^ x) - shares.reduce((sum, other) => sum + gfLog(share.x ^ other.x), 0)) % 255) +
        255) %
      255;
    share.data.forEach((value, i) => {
      if (value !== 0) result[i]! ^= EXP_TABLE[(gfLog(value) + logBasis) % 255]!;
    });
  }
  return result;
}

function createDigest(randomData: Uint8Array, sharedSecret: Uint8Array): Uint8Array {
  return Hash.hmac256(randomData, sharedSecret, { as: "Bytes" }).slice(0, DIGEST_LENGTH_BYTES);
}

function randomBytes(length: number): Uint8Array {
  return crypto.getRandomValues(new Uint8Array(length));
}

function splitSecret(threshold: number, shareCount: number, sharedSecret: Uint8Array): RawShare[] {
  if (threshold < 1 || threshold > shareCount || shareCount > MAX_SHARE_COUNT) {
    throw new Slip39Error(`Can't make ${threshold} of ${shareCount} shares.`);
  }
  // With a threshold of 1, every share is the secret itself, and no digest is used.
  if (threshold === 1) return Array.from({ length: shareCount }, (_, x) => ({ x, data: sharedSecret }));

  const randomShareCount = threshold - 2;
  const shares: RawShare[] = Array.from({ length: randomShareCount }, (_, x) => ({
    x,
    data: randomBytes(sharedSecret.length),
  }));
  const randomPart = randomBytes(sharedSecret.length - DIGEST_LENGTH_BYTES);
  const digest = createDigest(randomPart, sharedSecret);
  const baseShares = [
    ...shares,
    { x: DIGEST_INDEX, data: Bytes.concat(digest, randomPart) },
    { x: SECRET_INDEX, data: sharedSecret },
  ];
  for (let x = randomShareCount; x < shareCount; x++) shares.push({ x, data: interpolate(baseShares, x) });
  return shares;
}

function recoverSecret(threshold: number, shares: RawShare[]): Uint8Array {
  if (threshold === 1) return shares[0]!.data;
  const sharedSecret = interpolate(shares, SECRET_INDEX);
  const digestShare = interpolate(shares, DIGEST_INDEX);
  const digest = digestShare.slice(0, DIGEST_LENGTH_BYTES);
  const randomPart = digestShare.slice(DIGEST_LENGTH_BYTES);
  if (!Bytes.isEqual(digest, createDigest(randomPart, sharedSecret))) {
    throw new Slip39Error("These shares don't fit together: they're from different backups, or one has a mistake.");
  }
  return sharedSecret;
}

// ── Encryption with the passphrase (a 4-round Feistel cipher) ────────────────

/** Why a passphrase can't be used with SLIP-39, or undefined if it can: only printable ASCII. */
export function passphraseError(passphrase: string): string | undefined {
  return /^[\x20-\x7e]*$/.test(passphrase)
    ? undefined
    : "Use only letters, digits, spaces and the symbols on a US keyboard (printable ASCII)";
}

async function pbkdf2(password: Uint8Array, saltBytes: Uint8Array, iterations: number, length: number) {
  const key = await crypto.subtle.importKey("raw", new Uint8Array(password), "PBKDF2", false, ["deriveBits"]);
  const bits = await crypto.subtle.deriveBits(
    { name: "PBKDF2", hash: "SHA-256", salt: new Uint8Array(saltBytes), iterations },
    key,
    length * 8,
  );
  return new Uint8Array(bits);
}

function salt(identifier: number, extendable: boolean): Uint8Array {
  return extendable ? new Uint8Array() : Bytes.concat(CUSTOMIZATION_STRING_ORIG, Bytes.fromNumber(identifier, { size: 2 }));
}

async function feistel(
  input: Uint8Array,
  passphrase: string,
  iterationExponent: number,
  identifier: number,
  extendable: boolean,
  rounds: number[],
): Promise<Uint8Array> {
  const error = passphraseError(passphrase);
  if (error) throw new Slip39Error(error);
  if (input.length % 2 !== 0) throw new Slip39Error("A master secret has an even number of bytes.");
  const passphraseBytes = Bytes.fromString(passphrase);
  const iterations = (BASE_ITERATION_COUNT << iterationExponent) / ROUND_COUNT;
  let l = input.slice(0, input.length / 2);
  let r = input.slice(input.length / 2);
  for (const i of rounds) {
    const f = await pbkdf2(
      Bytes.concat(Uint8Array.of(i), passphraseBytes),
      Bytes.concat(salt(identifier, extendable), r),
      iterations,
      r.length,
    );
    [l, r] = [r, l.map((byte, j) => byte ^ f[j]!)];
  }
  return Bytes.concat(r, l);
}

// ── Making and combining shares ──────────────────────────────────────────────

/** Why a scheme can't be used, or undefined if it can. */
export function schemeError({ groupThreshold, groups }: Slip39Scheme): string | undefined {
  if (groups.length < 1 || groups.length > MAX_SHARE_COUNT) return `Use 1 to ${MAX_SHARE_COUNT} groups`;
  if (groupThreshold < 1 || groupThreshold > groups.length) return "Groups needed must be from 1 to the number of groups";
  for (const [i, { threshold, count }] of groups.entries()) {
    const name = groups.length > 1 ? `Group ${i + 1}` : "The group";
    if (count < 1 || count > MAX_SHARE_COUNT) return `${name}: use 1 to ${MAX_SHARE_COUNT} shares`;
    if (threshold < 1 || threshold > count) return `${name}: shares needed must be from 1 to its number of shares`;
    // SLIP-39 forbids it: every share would be the whole group secret.
    if (threshold === 1 && count > 1) return `${name}: 1 of ${count} isn't allowed, since each share would be a full copy. Use 1 of 1, or need 2 or more`;
  }
  return undefined;
}

export type GenerateSharesOptions = {
  passphrase?: string;
  /** Newer Trezor backups are extendable; older tools only read non-extendable ones. Default false. */
  extendable?: boolean;
  iterationExponent?: number;
};

/**
 * Encrypts a master secret (16 or 32 bytes, typically) with the passphrase and
 * splits it into shares by the scheme. Returns each group's shares' words.
 */
export async function generateShares(
  masterSecret: Uint8Array,
  scheme: Slip39Scheme,
  { passphrase = "", extendable = false, iterationExponent = DEFAULT_ITERATION_EXPONENT }: GenerateSharesOptions = {},
): Promise<string[][]> {
  const error = schemeError(scheme);
  if (error) throw new Slip39Error(error);
  if (masterSecret.length * 8 < MIN_STRENGTH_BITS) throw new Slip39Error("A master secret has at least 128 bits.");

  const identifier = Bytes.toNumber(randomBytes(2)) & ((1 << ID_LENGTH_BITS) - 1);
  const encrypted = await feistel(masterSecret, passphrase, iterationExponent, identifier, extendable, [0, 1, 2, 3]);
  const groupShares = splitSecret(scheme.groupThreshold, scheme.groups.length, encrypted);

  return scheme.groups.map(({ threshold, count }, groupIndex) =>
    splitSecret(threshold, count, groupShares[groupIndex]!.data).map((member) =>
      shareToMnemonic({
        identifier,
        extendable,
        iterationExponent,
        groupIndex,
        groupThreshold: scheme.groupThreshold,
        groupCount: scheme.groups.length,
        memberIndex: member.x,
        memberThreshold: threshold,
        value: member.data,
      }),
    ),
  );
}

/** Whether two shares are from the same backup. */
function sameBackup(a: Slip39Share, b: Slip39Share): boolean {
  return (
    a.identifier === b.identifier &&
    a.extendable === b.extendable &&
    a.iterationExponent === b.iterationExponent &&
    a.groupThreshold === b.groupThreshold &&
    a.groupCount === b.groupCount
  );
}

/** Decodes shares and sorts them into groups, checking they're from one backup. */
function decodeShares(mnemonics: string[]): Map<number, Slip39Share[]> {
  const shares = mnemonics.map(parseShare);
  const groups = new Map<number, Slip39Share[]>();
  for (const share of shares) {
    if (!sameBackup(share, shares[0]!)) {
      throw new Slip39Error("These shares are from different backups: their first words or group settings differ.");
    }
    const group = groups.get(share.groupIndex) ?? [];
    if (group.length > 0 && group[0]!.memberThreshold !== share.memberThreshold) {
      throw new Slip39Error(`The shares of group ${share.groupIndex + 1} need different numbers of shares.`);
    }
    // The same share entered twice counts once.
    if (!group.some((other) => shareToMnemonic(other) === shareToMnemonic(share))) group.push(share);
    groups.set(share.groupIndex, group);
  }
  return groups;
}

/**
 * Combines exactly enough shares (`groupThreshold` groups, each with exactly
 * its threshold of shares) and decrypts the master secret with the passphrase.
 * Every passphrase gives some master secret: a different passphrase gives a
 * different wallet. Throws a Slip39Error for shares that don't fit together.
 */
export async function combineShares(mnemonics: string[], passphrase = ""): Promise<Uint8Array> {
  if (mnemonics.length === 0) throw new Slip39Error("Add a share.");
  const groups = decodeShares(mnemonics);
  const first = groups.values().next().value![0]!;
  if (groups.size < first.groupThreshold) {
    throw new Slip39Error(`This backup needs shares from ${first.groupThreshold} groups; these are from ${groups.size}.`);
  }
  if (groups.size !== first.groupThreshold) {
    throw new Slip39Error(`Use shares from exactly ${first.groupThreshold} groups, not ${groups.size}.`);
  }
  for (const [index, shares] of groups) {
    if (shares.length !== shares[0]!.memberThreshold) {
      throw new Slip39Error(
        `Group ${index + 1} needs exactly ${shares[0]!.memberThreshold} shares; ${shares.length} were given.`,
      );
    }
  }

  const groupSecrets = [...groups].map(([index, shares]) => ({
    x: index,
    data: recoverSecret(
      shares[0]!.memberThreshold,
      shares.map((share) => ({ x: share.memberIndex, data: share.value })),
    ),
  }));
  const encrypted = recoverSecret(first.groupThreshold, groupSecrets);
  return feistel(encrypted, passphrase, first.iterationExponent, first.identifier, first.extendable, [3, 2, 1, 0]);
}

/** How a set of shares is doing toward recovering its backup. */
export type ShareProgress = {
  groupThreshold: number;
  groupCount: number;
  /** The groups that have shares, by index. */
  groups: { index: number; have: number; threshold: number; complete: boolean }[];
  /** Whether enough shares are here. */
  ready: boolean;
  /** Exactly enough of the shares to combine, once ready. */
  selection: string[];
};

/**
 * Sorts shares into groups and says how many more are needed. Throws a
 * Slip39Error for an invalid share or shares from different backups.
 */
export function shareProgress(mnemonics: string[]): ShareProgress {
  const groups = mnemonics.length > 0 ? decodeShares(mnemonics) : new Map<number, Slip39Share[]>();
  const first = groups.values().next().value?.[0];
  const groupThreshold = first?.groupThreshold ?? 0;
  const summary = [...groups]
    .map(([index, shares]) => {
      const threshold = shares[0]!.memberThreshold;
      return { index, have: shares.length, threshold, complete: shares.length >= threshold };
    });
  summary.sort((a, b) => a.index - b.index);
  const complete = summary.filter((group) => group.complete).slice(0, groupThreshold);
  const ready = first !== undefined && complete.length >= groupThreshold;
  return {
    groupThreshold,
    groupCount: first?.groupCount ?? 0,
    groups: summary,
    ready,
    selection: ready
      ? complete.flatMap(({ index, threshold }) => groups.get(index)!.slice(0, threshold).map(shareToMnemonic))
      : [],
  };
}
