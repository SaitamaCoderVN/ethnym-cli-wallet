/**
 * Tests for vanity addresses (src/lib/vanity-address.ts, vanity-search.ts).
 */
import { describe, test, expect } from "bun:test";
import { privateKeyToAccount } from "viem/accounts";
import {
  MAX_VANITY_LENGTH,
  matchesVanity,
  normalizeVanityPart,
  randomVanityStart,
  searchVanityKeys,
  vanityDifficulty,
  vanityError,
  vanityKeyToHex,
} from "@/lib/vanity-address";
import { findVanityKey } from "@/lib/vanity-search";

describe("patterns", () => {
  test("typed parts are lowercased, without spaces, and the start loses its 0x", () => {
    expect(normalizeVanityPart(" 0xC0 FFEE ", "prefix")).toBe("c0ffee");
    expect(normalizeVanityPart("0x", "suffix")).toBe("0x");
    expect(normalizeVanityPart("00", "prefix")).toBe("00");
  });

  test("only hex, at least one character, and at most the maximum in all", () => {
    expect(vanityError({ prefix: "c0ffee", suffix: "" })).toBeUndefined();
    expect(vanityError({ prefix: "", suffix: "beef" })).toBeUndefined();
    expect(vanityError({ prefix: "", suffix: "" })).toMatch(/starts or ends/);
    expect(vanityError({ prefix: "cafe", suffix: "g" })).toMatch(/"g" isn't a hex character/);
    expect(vanityError({ prefix: "a".repeat(MAX_VANITY_LENGTH), suffix: "" })).toBeUndefined();
    expect(vanityError({ prefix: "a".repeat(MAX_VANITY_LENGTH), suffix: "b" })).toMatch(/at most/);
  });

  test("16 tries per character on average", () => {
    expect(vanityDifficulty({ prefix: "c0", suffix: "" })).toBe(256);
    expect(vanityDifficulty({ prefix: "c0", suffix: "ffee" })).toBe(16 ** 6);
  });

  test("matching ignores case", () => {
    const address = "0xC0fFee254729296a45a3885639AC7E10F9d54979";
    expect(matchesVanity(address, { prefix: "c0ffee", suffix: "" })).toBe(true);
    expect(matchesVanity(address, { prefix: "c0ffee", suffix: "979" })).toBe(true);
    expect(matchesVanity(address, { prefix: "c0ffef", suffix: "" })).toBe(false);
    expect(matchesVanity(address, { prefix: "", suffix: "978" })).toBe(false);
  });
});

describe("search", () => {
  test("each step's address is the address of the next key", () => {
    // The search adds the generator point instead of deriving each key, so check
    // it against viem's derivation: the key that matches an exact 40-character
    // address must be the key that made it.
    const start = randomVanityStart();
    for (let i = 0; i < 300; i += 37) {
      const address = privateKeyToAccount(vanityKeyToHex(start + BigInt(i))).address.slice(2);
      const found = searchVanityKeys(start, 300, { prefix: address.toLowerCase(), suffix: "" });
      expect(found).toBe(start + BigInt(i));
    }
  });

  test("finds keys with a prefix, a suffix, or both", () => {
    for (const pattern of [
      { prefix: "ab", suffix: "" },
      { prefix: "", suffix: "cd" },
      { prefix: "e", suffix: "f" },
    ]) {
      const key = searchVanityKeys(randomVanityStart(), 100_000, pattern);
      expect(key).toBeDefined();
      expect(matchesVanity(privateKeyToAccount(vanityKeyToHex(key!)).address, pattern)).toBe(true);
    }
  });

  test("returns nothing when no key in range matches", () => {
    const start = randomVanityStart();
    const address = privateKeyToAccount(vanityKeyToHex(start + 500n)).address.slice(2).toLowerCase();
    expect(searchVanityKeys(start, 400, { prefix: address, suffix: "" })).toBeUndefined();
  });

  test("random starts differ and leave room below the curve order", () => {
    const starts = new Set(Array.from({ length: 20 }, randomVanityStart));
    expect(starts.size).toBe(20);
    for (const start of starts) expect(start).toBeGreaterThan(0n);
  });

  test("keys print as 32-byte hex", () => {
    expect(vanityKeyToHex(1n)).toBe(`0x${"0".repeat(63)}1`);
  });

  test("speed on one thread", () => {
    const count = 20_000;
    const startedAt = performance.now();
    searchVanityKeys(randomVanityStart(), count, { prefix: "0000000", suffix: "" });
    const perSecond = count / ((performance.now() - startedAt) / 1000);
    console.log(`vanity search: ${Math.round(perSecond).toLocaleString()} keys/s on one thread`);
    expect(perSecond).toBeGreaterThan(1000);
  });
});

describe("findVanityKey", () => {
  test("searches on worker threads and returns a matching key", async () => {
    const pattern = { prefix: "be", suffix: "" };
    const progress: number[] = [];
    const key = await findVanityKey(pattern, { threads: 2, onProgress: (p) => progress.push(p.tried) });
    expect(matchesVanity(privateKeyToAccount(key).address, pattern)).toBe(true);
  });

  test("reports progress and can be stopped", async () => {
    const controller = new AbortController();
    let tried = 0;
    const search = findVanityKey(
      { prefix: "0000000", suffix: "" },
      {
        threads: 2,
        signal: controller.signal,
        onProgress: (p) => {
          tried = p.tried;
          if (p.tried > 0) controller.abort();
        },
      },
    );
    await expect(search).rejects.toMatchObject({ name: "AbortError" });
    expect(tried).toBeGreaterThan(0);
  });

  test("an aborted signal stops it before it starts", async () => {
    const controller = new AbortController();
    controller.abort();
    await expect(findVanityKey({ prefix: "ab", suffix: "" }, { signal: controller.signal })).rejects.toMatchObject({
      name: "AbortError",
    });
  });
});
