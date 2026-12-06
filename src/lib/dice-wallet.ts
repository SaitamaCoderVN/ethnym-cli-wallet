import { Bytes, Hash, Mnemonic } from "ox";
import type { Hex } from "viem";
import { entropyToMnemonic } from "@scure/bip39";
import { privateKeyToAccount } from "viem/accounts";
import type { WalletSecret } from "@/types/wallet";
import type { NewWalletKind } from "@/lib/ethnym-wallet";

// Creating a password wallet from dice rolls: see "Creating from dice" in
// docs/wallet-format.md. Keep this file identical across the ETHnym apps.
//
// A six-sided die uses the Coldcard / SeedSigner method, so those devices can
// check the result: the secret is the SHA-256 of the rolls as text
// ("3615226…"), its first 16 bytes for 12 words and all 32 for 24 words or a
// private key. A 16-sided die's rolls are hex digits that are the secret itself.

/** A six-sided die (faces 1–6) or a 16-sided hex die (faces 0–F). */
export type Die = "d6" | "d16";

const FACES: Record<Die, string> = { d6: "123456", d16: "0123456789abcdef" };

const segmenter = new Intl.Segmenter();

/** A string's characters as a person sees them: an emoji is one, not two. */
const characters = (text: string): string[] => Array.from(segmenter.segment(text), (s) => s.segment);

/** The faces of a die, in keypad order. */
export function dieFaces(die: Die): string[] {
  return characters(FACES[die]);
}

/**
 * How many rolls a wallet needs. On a six-sided die, at least this many: each
 * roll is about 2.58 bits, so 50 rolls cover 128 bits and 99 rolls (255.9 bits)
 * is the hardware-wallet convention for 256. On a 16-sided die, exactly this
 * many: each roll is one hex digit of the secret.
 */
export function requiredRolls(die: Die, kind: NewWalletKind): number {
  const long = kind !== "12-words";
  if (die === "d6") return long ? 99 : 50;
  return long ? 64 : 32;
}

/** Whether a die needs exactly requiredRolls() rolls, rather than at least that many. */
export function needsExactRolls(die: Die): boolean {
  return die === "d16";
}

/** The rolls as used: spaces and separators removed, hex lowercased. */
export function normalizeRolls(input: string, die: Die): string {
  const compact = input.replace(/[\s,.\-_]/g, "");
  return die === "d16" ? compact.toLowerCase() : compact;
}

function plural(n: number, word: string): string {
  return `${n} ${word}${n === 1 ? "" : "s"}`;
}

/** Why the (normalized) rolls can't make this wallet yet, or undefined if they can. */
export function rollsError(rolls: string, die: Die, kind: NewWalletKind): string | undefined {
  const invalid = characters(rolls).find((roll) => !FACES[die].includes(roll));
  if (invalid !== undefined) {
    return die === "d6"
      ? `"${invalid}" isn't a six-sided roll: use 1–6`
      : `"${invalid}" isn't a hex roll: use 0–9 and a–f`;
  }
  const needed = requiredRolls(die, kind);
  if (rolls.length < needed) return `${plural(needed - rolls.length, "more roll")} needed`;
  if (needsExactRolls(die) && rolls.length > needed) {
    return `${plural(rolls.length - needed, "roll")} too many: a hex die needs exactly ${needed}`;
  }
  return undefined;
}

/** SHA-256 of six-sided rolls as text, the digest Coldcard and SeedSigner compute. */
export function diceHash(rolls: string): Hex {
  return Hash.sha256(Bytes.fromString(rolls), { as: "Hex" });
}

/**
 * The entropy the rolls make: SHA-256 of the rolls (six-sided) or the rolls as
 * bytes (16-sided), cut to 16 bytes for 12 words. Throws if the rolls aren't
 * complete.
 */
export function diceEntropy(rolls: string, die: Die, kind: NewWalletKind): Uint8Array {
  const error = rollsError(rolls, die, kind);
  if (error) throw new Error(error);
  const bytes = die === "d6" ? Bytes.fromHex(diceHash(rolls)) : Bytes.fromHex(`0x${rolls}`);
  return kind === "12-words" ? bytes.slice(0, 16) : bytes;
}

/**
 * The secret phrase or private key the rolls make. Throws if the rolls aren't
 * complete, or (very rarely) don't make a valid private key.
 */
export function diceToWalletSecret(rolls: string, die: Die, kind: NewWalletKind): WalletSecret {
  const entropy = diceEntropy(rolls, die, kind);
  if (kind !== "private-key") {
    return { type: "secret-phrase", phrase: entropyToMnemonic(entropy, Mnemonic.english) };
  }
  const privateKey = Bytes.toHex(entropy);
  try {
    // Rejects keys outside the secp256k1 curve order, such as all zeros or all Fs.
    privateKeyToAccount(privateKey);
  } catch {
    throw new Error(
      die === "d6"
        ? "These rolls don't make a valid private key. Add one more roll."
        : "These rolls don't make a valid private key. Roll again.",
    );
  }
  return { type: "private-key", privateKey };
}

/**
 * Signs that the rolls weren't really random: a long run of one face, counting
 * (1, 2, 3, …), or a very uneven spread. These are warnings, not errors: fair
 * dice produce them only about once in a thousand wallets.
 */
export function rollWarnings(rolls: string, die: Die): string[] {
  const faces = FACES[die];
  if (rolls.length < 12 || characters(rolls).some((roll) => !faces.includes(roll))) return [];
  const warnings: string[] = [];

  let longest = 1;
  let run = 1;
  let counting = 0;
  for (let i = 1; i < rolls.length; i++) {
    run = rolls[i] === rolls[i - 1] ? run + 1 : 1;
    longest = Math.max(longest, run);
    if (faces.indexOf(rolls[i]!) === (faces.indexOf(rolls[i - 1]!) + 1) % faces.length) counting++;
  }
  if (longest >= (die === "d6" ? 8 : 5)) {
    warnings.push(`The same number came up ${longest} times in a row.`);
  }
  if (counting / (rolls.length - 1) > 0.5) {
    warnings.push("The rolls look like counting (1, 2, 3, …) rather than rolling.");
  }

  // Chi-square goodness of fit, at about p = 0.001. Only meaningful with at
  // least 5 expected rolls per face, so not for the 16-sided die's 32–64 rolls.
  const expected = rolls.length / faces.length;
  if (expected >= 5) {
    const chiSquare = characters(faces).reduce((sum, face) => {
      const count = characters(rolls).filter((roll) => roll === face).length;
      return sum + (count - expected) ** 2 / expected;
    }, 0);
    if (chiSquare > 20.5) {
      warnings.push("Some numbers came up far more often than others. Check the die, or roll it in a cup.");
    }
  }
  return warnings;
}

/** Rolls in groups of five ("36152 26411 …"), hex in capitals like the die's faces. */
export function formatRolls(rolls: string): string {
  return (rolls.toUpperCase().match(/.{1,5}/g) ?? []).join(" ");
}
