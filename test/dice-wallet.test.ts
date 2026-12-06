/**
 * Tests for dice-roll wallets (src/lib/dice-wallet.ts).
 */
import { describe, test, expect } from "bun:test";
import { Bytes } from "ox";
import { entropyToMnemonic } from "@scure/bip39";
import { english } from "viem/accounts";
import { mnemonicToAccount, privateKeyToAccount } from "viem/accounts";
import {
  diceEntropy,
  diceHash,
  diceToWalletSecret,
  formatRolls,
  normalizeRolls,
  requiredRolls,
  rollsError,
  rollWarnings,
} from "@/lib/dice-wallet";
import { createWalletFromDice, decryptSecret } from "@/lib/ethnym-wallet";
import { privateKeyMeta, secretPhraseMeta } from "@/lib/wallet-meta";

// Fair-looking six-sided rolls: no long runs, no counting, an even spread.
const ROLLS_99 =
  "334332615356524544264133164536335554245662235453322112252225416461366455465244115241643634252214443";
const ROLLS_50 = ROLLS_99.slice(0, 50);

/** SHA-256 with the browser's own implementation, independent of ox. */
async function webCryptoSha256(text: string): Promise<Uint8Array> {
  return new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text)));
}

describe("roll counts", () => {
  test("six-sided: at least 50 for 12 words, 99 for 24 words or a private key", () => {
    expect(requiredRolls("d6", "12-words")).toBe(50);
    expect(requiredRolls("d6", "24-words")).toBe(99);
    expect(requiredRolls("d6", "private-key")).toBe(99);
  });

  test("16-sided: exactly 32 for 12 words, 64 for 24 words or a private key", () => {
    expect(requiredRolls("d16", "12-words")).toBe(32);
    expect(requiredRolls("d16", "24-words")).toBe(64);
    expect(requiredRolls("d16", "private-key")).toBe(64);
  });

  test("99 six-sided rolls are close to 256 bits, and 50 cover 128", () => {
    expect(99 * Math.log2(6)).toBeGreaterThan(255.9);
    expect(50 * Math.log2(6)).toBeGreaterThan(128);
  });
});

describe("rolls input", () => {
  test("spaces and separators are removed, and hex is lowercased", () => {
    expect(normalizeRolls(" 36152 26411,3-6 ", "d6")).toBe("361522641136");
    expect(normalizeRolls("3F A0 9c", "d16")).toBe("3fa09c");
  });

  test("rejects faces the die doesn't have", () => {
    expect(rollsError("1230", "d6", "12-words")).toMatch(/"0" isn't a six-sided roll/);
    expect(rollsError("127", "d6", "12-words")).toMatch(/"7" isn't a six-sided roll/);
    expect(rollsError("3fg", "d16", "12-words")).toMatch(/"g" isn't a hex roll/);
  });

  test("counts the rolls still needed", () => {
    expect(rollsError(ROLLS_50.slice(0, 49), "d6", "12-words")).toBe("1 more roll needed");
    expect(rollsError(ROLLS_50.slice(0, 40), "d6", "12-words")).toBe("10 more rolls needed");
    expect(rollsError(ROLLS_50, "d6", "12-words")).toBeUndefined();
    expect(rollsError(ROLLS_99, "d6", "12-words")).toBeUndefined();
  });

  test("a hex die needs exactly the right number of rolls", () => {
    expect(rollsError("a".repeat(31), "d16", "12-words")).toBe("1 more roll needed");
    expect(rollsError("ab".repeat(16), "d16", "12-words")).toBeUndefined();
    expect(rollsError("ab".repeat(16) + "c", "d16", "12-words")).toMatch(/1 roll too many/);
  });

  test("rolls are shown in groups of five, hex in capitals", () => {
    expect(formatRolls("361522641136")).toBe("36152 26411 36");
    expect(formatRolls("3fa09c")).toBe("3FA09 C");
  });
});

describe("six-sided dice (Coldcard / SeedSigner method)", () => {
  test("the hash is SHA-256 of the rolls as text", async () => {
    const expected = await webCryptoSha256(ROLLS_99);
    expect(diceHash(ROLLS_99)).toBe(Bytes.toHex(expected));
  });

  test("12 words come from the first 16 bytes of the hash", async () => {
    const entropy = (await webCryptoSha256(ROLLS_50)).slice(0, 16);
    expect(diceEntropy(ROLLS_50, "d6", "12-words")).toEqual(entropy);
    expect(diceToWalletSecret(ROLLS_50, "d6", "12-words")).toEqual({
      type: "secret-phrase",
      phrase: entropyToMnemonic(entropy, english),
    });
  });

  test("24 words come from all 32 bytes of the hash", async () => {
    const entropy = await webCryptoSha256(ROLLS_99);
    const secret = diceToWalletSecret(ROLLS_99, "d6", "24-words");
    expect(secret).toEqual({ type: "secret-phrase", phrase: entropyToMnemonic(entropy, english) });
    if (secret.type === "secret-phrase") expect(secret.phrase.split(" ")).toHaveLength(24);
  });

  test("a private key is the whole hash", () => {
    expect(diceToWalletSecret(ROLLS_99, "d6", "private-key")).toEqual({
      type: "private-key",
      privateKey: diceHash(ROLLS_99),
    });
  });

  test("extra rolls change the wallet", () => {
    const fifty = diceToWalletSecret(ROLLS_50, "d6", "12-words");
    const fiftyOne = diceToWalletSecret(ROLLS_99.slice(0, 51), "d6", "12-words");
    expect(fiftyOne).not.toEqual(fifty);
  });

  test("throws for too few rolls", () => {
    expect(() => diceToWalletSecret(ROLLS_50.slice(0, 49), "d6", "12-words")).toThrow(/1 more roll needed/);
  });
});

describe("16-sided dice", () => {
  // Official BIP-39 test vectors (trezor/python-mnemonic, vectors.json).
  test.each([
    ["00000000000000000000000000000000", `${"abandon ".repeat(11)}about`],
    ["7f7f7f7f7f7f7f7f7f7f7f7f7f7f7f7f", "legal winner thank year wave sausage worth useful legal winner thank yellow"],
    ["80808080808080808080808080808080", "letter advice cage absurd amount doctor acoustic avoid letter advice cage above"],
    ["ffffffffffffffffffffffffffffffff", `${"zoo ".repeat(11)}wrong`],
    ["0".repeat(64), `${"abandon ".repeat(23)}art`],
    ["f".repeat(64), `${"zoo ".repeat(23)}vote`],
  ])("the rolls %s are the entropy of the BIP-39 test vector", (rolls, phrase) => {
    const kind = rolls.length === 32 ? "12-words" : "24-words";
    expect(diceToWalletSecret(rolls, "d16", kind)).toEqual({ type: "secret-phrase", phrase });
  });

  test("the rolls are the private key", () => {
    const rolls = "ac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80";
    expect(diceToWalletSecret(rolls.toUpperCase().toLowerCase(), "d16", "private-key")).toEqual({
      type: "private-key",
      privateKey: `0x${rolls}`,
    });
  });

  test("rolls that aren't a valid private key ask for a re-roll", () => {
    expect(() => diceToWalletSecret("0".repeat(64), "d16", "private-key")).toThrow(/Roll again/);
    expect(() => diceToWalletSecret("f".repeat(64), "d16", "private-key")).toThrow(/Roll again/);
  });
});

describe("pattern warnings", () => {
  test("fair-looking rolls have none", () => {
    expect(rollWarnings(ROLLS_99, "d6")).toEqual([]);
    expect(rollWarnings(ROLLS_50, "d6")).toEqual([]);
    expect(rollWarnings("3fa09c1e7b2d48a56f0e9c3b1d7a2e84", "d16")).toEqual([]);
  });

  test("a long run of one number", () => {
    // Rolls 19 and 28 are a 6 and a 3, so the 1s make a run of exactly 8.
    const rolls = ROLLS_50.slice(0, 20) + "11111111" + ROLLS_50.slice(28);
    expect(rollWarnings(rolls, "d6")).toContain("The same number came up 8 times in a row.");
    expect(rollWarnings(["3fa09c1e7b2d4", "aaaaa", "8a56f0e9c3b1d"].join(""), "d16")[0]).toMatch(/5 times in a row/);
  });

  test("counting instead of rolling", () => {
    expect(rollWarnings("123456".repeat(9), "d6")).toContain(
      "The rolls look like counting (1, 2, 3, …) rather than rolling.",
    );
    expect(rollWarnings("0123456789abcdef".repeat(2), "d16")[0]).toMatch(/counting/);
  });

  test("a very uneven spread", () => {
    const warnings = rollWarnings("13".repeat(25), "d6");
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toMatch(/far more often than others/);
  });

  test("nothing to say about a handful of rolls or invalid input", () => {
    expect(rollWarnings("1111", "d6")).toEqual([]);
    expect(rollWarnings("1111111111117", "d6")).toEqual([]);
  });
});

describe("createWalletFromDice", () => {
  test("encrypts the rolls' phrase with the password", () => {
    const wallet = createWalletFromDice("12-words", "d6", ROLLS_50, "pass", "Dice");
    const secret = diceToWalletSecret(ROLLS_50, "d6", "12-words");
    if (secret.type !== "secret-phrase") throw new Error("expected a phrase");

    expect(wallet.meta).toEqual(secretPhraseMeta());
    expect(wallet.name).toBe("Dice");
    expect(wallet.address).toBe(mnemonicToAccount(secret.phrase).address);
    expect(decryptSecret(wallet, "pass")).toEqual(secret);
  });

  test("encrypts the rolls' private key with the password", () => {
    const rolls = "ac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80";
    const wallet = createWalletFromDice("private-key", "d16", rolls, "pass", "Hex");

    expect(wallet.meta).toEqual(privateKeyMeta());
    expect(wallet.address).toBe(privateKeyToAccount(`0x${rolls}`).address);
    expect(decryptSecret(wallet, "pass")).toEqual({ type: "private-key", privateKey: `0x${rolls}` });
  });

  test("throws for incomplete rolls", () => {
    expect(() => createWalletFromDice("24-words", "d6", ROLLS_50, "pass", "Dice")).toThrow(/49 more rolls/);
  });
});
