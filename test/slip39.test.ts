/**
 * Tests for SLIP-39 (src/lib/slip39.ts), against SatoshiLabs' official vectors
 * (tests/fixtures/slip39-vectors.json, from trezor/python-shamir-mnemonic).
 */
import { describe, test, expect } from "bun:test";
import { expectValue } from "./helpers";
import { Bytes } from "ox";
import { HDKey } from "viem/accounts";
import vectors from "./fixtures/slip39-vectors.json";
import {
  Slip39Error,
  combineShares,
  generateShares,
  normalizeShare,
  parseShare,
  passphraseError,
  schemeError,
  shareProgress,
  shareToMnemonic,
  type Slip39Scheme,
} from "@/lib/slip39";
import { SLIP39_WORDS } from "@/lib/slip39-wordlist";

type Vector = [description: string, mnemonics: string[], masterSecret: string, xprv: string];

describe("official test vectors", () => {
  test.each(vectors as Vector[])("%s", async (_description, mnemonics, masterSecret, xprv) => {
    if (masterSecret) {
      const secret = await combineShares(mnemonics, "TREZOR");
      expect(Bytes.toHex(secret).slice(2)).toBe(masterSecret);
      // The master secret is the BIP-32 seed.
      expect(HDKey.fromMasterSeed(secret).privateExtendedKey).toBe(xprv);
      // Decoding and encoding each share gives back the same words.
      for (const mnemonic of mnemonics) expect(shareToMnemonic(parseShare(mnemonic))).toBe(mnemonic);
    } else {
      await expect(combineShares(mnemonics, "TREZOR")).rejects.toBeInstanceOf(Slip39Error);
    }
  });
});

describe("words", () => {
  test("1024 sorted words, each unique by its first four letters", () => {
    expect(SLIP39_WORDS).toHaveLength(1024);
    expectValue(SLIP39_WORDS.toSorted()).toEqual(SLIP39_WORDS);
    expect(new Set(SLIP39_WORDS.map((word) => word.slice(0, 4))).size).toBe(1024);
  });

  test("shares can be typed with capitals, extra spaces, or each word's first four letters", () => {
    const [, [mnemonic]] = vectors[0] as Vector;
    const short = mnemonic!
      .split(" ")
      .map((word) => word.slice(0, 4))
      .join("  ");
    expectValue(normalizeShare(`  ${short.toUpperCase()}\n`)).toBe(mnemonic);
  });

  test("an unknown word is named", () => {
    const [, [mnemonic]] = vectors[0] as Vector;
    expect(() => parseShare(mnemonic!.replace(/^\S+/, "bitcoin"))).toThrow(/"bitcoin" isn't a share word/);
  });

  test("a typo fails the checksum", () => {
    const [, [mnemonic]] = vectors[1] as Vector;
    expect(() => parseShare(mnemonic!)).toThrow(/typo/);
  });
});

describe("schemes", () => {
  test("any combination SLIP-39 allows", () => {
    expect(schemeError({ groupThreshold: 1, groups: [{ threshold: 1, count: 1 }] })).toBeUndefined();
    expect(schemeError({ groupThreshold: 1, groups: [{ threshold: 3, count: 5 }] })).toBeUndefined();
    expect(
      schemeError({
        groupThreshold: 2,
        groups: [
          { threshold: 2, count: 3 },
          { threshold: 1, count: 1 },
          { threshold: 16, count: 16 },
        ],
      }),
    ).toBeUndefined();
    // Any one group is enough: every group recovers the secret on its own.
    expect(
      schemeError({ groupThreshold: 1, groups: [{ threshold: 1, count: 1 }, { threshold: 2, count: 2 }] }),
    ).toBeUndefined();
  });

  test("refuses what SLIP-39 doesn't allow", () => {
    expect(schemeError({ groupThreshold: 1, groups: [] })).toMatch(/1 to 16 groups/);
    expect(schemeError({ groupThreshold: 2, groups: [{ threshold: 1, count: 1 }] })).toMatch(/Groups needed/);
    expect(schemeError({ groupThreshold: 1, groups: [{ threshold: 1, count: 3 }] })).toMatch(/1 of 3 isn't allowed/);
    expect(schemeError({ groupThreshold: 1, groups: [{ threshold: 4, count: 3 }] })).toMatch(/shares needed/);
    expect(schemeError({ groupThreshold: 1, groups: [{ threshold: 2, count: 17 }] })).toMatch(/1 to 16 shares/);
    expect(
      schemeError({ groupThreshold: 1, groups: Array.from({ length: 17 }, () => ({ threshold: 1, count: 1 })) }),
    ).toMatch(/1 to 16 groups/);
  });
});

/** Every way to pick `k` items of `items`. */
function choose<T>(items: T[], k: number): T[][] {
  if (k === 0) return [[]];
  return items.flatMap((item, i) => choose(items.slice(i + 1), k - 1).map((rest) => [item, ...rest]));
}

describe("making and combining shares", () => {
  const secret16 = Bytes.random(16);
  const secret32 = Bytes.random(32);

  test.each<[string, Slip39Scheme]>([
    ["1 of 1", { groupThreshold: 1, groups: [{ threshold: 1, count: 1 }] }],
    ["2 of 3", { groupThreshold: 1, groups: [{ threshold: 2, count: 3 }] }],
    ["3 of 5", { groupThreshold: 1, groups: [{ threshold: 3, count: 5 }] }],
    ["5 of 5", { groupThreshold: 1, groups: [{ threshold: 5, count: 5 }] }],
    [
      "2 of 3 groups",
      {
        groupThreshold: 2,
        groups: [
          { threshold: 2, count: 3 },
          { threshold: 1, count: 1 },
          { threshold: 3, count: 5 },
        ],
      },
    ],
  ])("%s: every sufficient set gives the secret back, and fewer shares don't", async (_name, scheme) => {
    const groups = await generateShares(secret16, scheme, { passphrase: "TREZOR" });
    expect(groups.map((shares) => shares.length)).toEqual(scheme.groups.map((group) => group.count));
    for (const share of groups.flat()) expect(share.split(" ")).toHaveLength(20);

    for (const groupSet of choose([...groups.keys()], scheme.groupThreshold)) {
      // Exactly the threshold of each chosen group, in every combination of the first group.
      const firstGroup = groupSet[0]!;
      for (const firstShares of choose(groups[firstGroup]!, scheme.groups[firstGroup]!.threshold)) {
        const rest = groupSet.slice(1).flatMap((g) => groups[g]!.slice(0, scheme.groups[g]!.threshold));
        expect(await combineShares([...firstShares, ...rest], "TREZOR")).toEqual(secret16);
      }
    }

    const needed = scheme.groups[0]!.threshold;
    if (needed > 1) {
      await expect(combineShares(groups[0]!.slice(0, needed - 1), "TREZOR")).rejects.toThrow(Slip39Error);
    }
  });

  test("256-bit secrets make 33-word shares", async () => {
    const [shares] = await generateShares(secret32, { groupThreshold: 1, groups: [{ threshold: 2, count: 3 }] });
    expect(shares![0]!.split(" ")).toHaveLength(33);
    expect(await combineShares([shares![2]!, shares![0]!])).toEqual(secret32);
  });

  test("a different passphrase gives a different secret, not an error", async () => {
    const [shares] = await generateShares(secret16, { groupThreshold: 1, groups: [{ threshold: 2, count: 2 }] });
    const standard = await combineShares(shares!);
    expect(standard).toEqual(secret16);
    const hidden = await combineShares(shares!, "hidden");
    expect(hidden).toHaveLength(16);
    expect(hidden).not.toEqual(secret16);
  });

  test("shares are non-extendable with iteration exponent 1, so older Trezor firmware reads them too", async () => {
    const [[share]] = (await generateShares(secret16, { groupThreshold: 1, groups: [{ threshold: 1, count: 1 }] })) as [
      [string],
    ];
    expect(parseShare(share)).toMatchObject({ extendable: false, iterationExponent: 1 });
  });

  test("shares of one backup share an identifier; another backup's don't fit", async () => {
    const scheme = { groupThreshold: 1, groups: [{ threshold: 2, count: 3 }] };
    const [a] = await generateShares(secret16, scheme);
    const [b] = await generateShares(secret16, scheme);
    expect(new Set(a!.map((share) => parseShare(share).identifier)).size).toBe(1);
    if (parseShare(a![0]!).identifier !== parseShare(b![0]!).identifier) {
      await expect(combineShares([a![0]!, b![1]!])).rejects.toThrow(/different backups/);
    }
  });

  test("passphrases are printable ASCII", async () => {
    expect(passphraseError("Correct horse ~ 42!")).toBeUndefined();
    expect(passphraseError("café")).toMatch(/printable ASCII/);
    await expect(
      generateShares(secret16, { groupThreshold: 1, groups: [{ threshold: 1, count: 1 }] }, { passphrase: "café" }),
    ).rejects.toThrow(/printable ASCII/);
  });
});

describe("progress", () => {
  test("counts shares per group and picks exactly enough once ready", async () => {
    const scheme = {
      groupThreshold: 2,
      groups: [
        { threshold: 2, count: 3 },
        { threshold: 1, count: 1 },
        { threshold: 2, count: 2 },
      ],
    };
    const groups = await generateShares(Bytes.random(16), scheme);

    expect(shareProgress([])).toMatchObject({ ready: false, groups: [], selection: [] });

    let progress = shareProgress([groups[0]![0]!]);
    expect(progress).toMatchObject({ groupThreshold: 2, groupCount: 3, ready: false });
    expect(progress.groups).toEqual([{ index: 0, have: 1, threshold: 2, complete: false }]);

    // More shares than needed, and one entered twice: only exactly enough are picked.
    const all = [groups[0]![0]!, groups[0]![1]!, groups[0]![2]!, groups[0]![1]!, groups[2]![0]!, groups[2]![1]!];
    progress = shareProgress(all);
    expect(progress.ready).toBe(true);
    expect(progress.groups.map((g) => [g.index, g.have, g.complete])).toEqual([
      [0, 3, true],
      [2, 2, true],
    ]);
    expect(progress.selection).toHaveLength(4);
    await expect(combineShares(progress.selection)).resolves.toHaveLength(16);
  });
});
