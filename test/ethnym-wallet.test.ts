/**
 * Tests for the shared wallet functions in src/lib/ethnym-wallet.ts.
 */
import { describe, test, expect, beforeAll } from "bun:test";
import { Keystore, Bytes } from "ox";
import type { Hex } from "viem";
import { mnemonicToAccount, privateKeyToAccount } from "viem/accounts";
import { HDKey, hdKeyToAccount } from "viem/accounts";
import {
  accountRecord,
  addWalletAccount,
  canAddAccounts,
  checkWalletAccess,
  createWallet,
  createWalletFromDice,
  decryptSecret,
  decryptWalletToAccount,
  encryptPrivateKey,
  encryptSecretPhrase,
  importWallet,
  looksLikePrivateKey,
  nextAccountPath,
  phraseAccounts,
  canOpenHiddenWallet,
  openHiddenWallet,
  revealWalletSecret,
  parsePrivateKey,
  secretToString,
  sharesSecret,
  unlockWallet,
} from "@/lib/ethnym-wallet";
import { privateKeyMeta, secretPhraseMeta, walletLabel } from "@/lib/wallet-meta";
import { forgetSessionSecrets, sessionPassphrase } from "@/lib/session-secrets";
import type { PasskeyWallet, WalletKeystore } from "@/types/wallet";

const PHRASE = "test test test test test test test test test test test junk";
const PHRASE_24 =
  "abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon " +
  "abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon art";
// Hardhat's first test account: the key of PHRASE's first account.
const PRIVATE_KEY: Hex = "0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80";
const PASSWORD = "correct horse battery staple";
const ADDRESS = mnemonicToAccount(PHRASE).address;
// secp256k1's curve order: the first value too large to be a private key.
const CURVE_ORDER = "0xfffffffffffffffffffffffffffffffebaaedce6af48a03bbfd25e8cd0364141";

// The create/encrypt functions use the full 262,144 PBKDF2 iterations.
// Keystores built here use fewer, so the decrypt tests stay fast.
function quickKeystore(plaintext: Hex | Uint8Array) {
  const [key, opts] = Keystore.pbkdf2({ password: PASSWORD, iterations: 1_000 });
  return Keystore.encrypt(plaintext, key, opts);
}

function quickRecord(meta: Record<string, unknown>, phrase = PHRASE, address: string = ADDRESS): WalletKeystore {
  return { ...quickKeystore(Bytes.fromString(phrase)), meta, name: "Test", address } as unknown as WalletKeystore;
}

function quickPrivateKeyRecord(): WalletKeystore {
  return { ...quickKeystore(PRIVATE_KEY), meta: privateKeyMeta(), name: "Key", address: ADDRESS } as WalletKeystore;
}

describe("private key input", () => {
  test("PRIVATE_KEY belongs to PHRASE's first account", () => {
    expect(privateKeyToAccount(PRIVATE_KEY).address).toBe(ADDRESS);
  });

  test("accepts 64 hex characters with or without 0x, normalised to lowercase 0x", () => {
    expect(parsePrivateKey(PRIVATE_KEY)).toBe(PRIVATE_KEY);
    expect(parsePrivateKey(PRIVATE_KEY.slice(2))).toBe(PRIVATE_KEY);
    expect(parsePrivateKey(`  0X${PRIVATE_KEY.slice(2).toUpperCase()}\n`)).toBe(PRIVATE_KEY);
  });

  test("rejects input of the wrong shape", () => {
    expect(parsePrivateKey(PHRASE)).toBeUndefined();
    expect(parsePrivateKey(PRIVATE_KEY.slice(0, -1))).toBeUndefined();
    expect(parsePrivateKey(`${PRIVATE_KEY}00`)).toBeUndefined();
    expect(parsePrivateKey(`0x${"g".repeat(64)}`)).toBeUndefined();
  });

  test("rejects keys outside the curve", () => {
    expect(looksLikePrivateKey(`0x${"0".repeat(64)}`)).toBe(true);
    expect(parsePrivateKey(`0x${"0".repeat(64)}`)).toBeUndefined();
    expect(parsePrivateKey(CURVE_ORDER)).toBeUndefined();
  });

  test("a secret phrase doesn't look like a private key", () => {
    expect(looksLikePrivateKey(PHRASE)).toBe(false);
    expect(looksLikePrivateKey(PHRASE_24)).toBe(false);
  });
});

describe("createWallet", () => {
  test.each([
    ["12-words", 12],
    ["24-words", 24],
  ] as const)("%s creates a secret-phrase wallet of %i words", (kind, words) => {
    const wallet = createWallet(kind, PASSWORD, "New");
    expect(wallet.meta).toEqual(secretPhraseMeta());
    const secret = decryptSecret(wallet, PASSWORD);
    expect(secret.type).toBe("secret-phrase");
    expect(secretToString(secret).split(" ")).toHaveLength(words);
    expect<unknown>(decryptWalletToAccount(wallet, PASSWORD).address).toBe(wallet.address);
  });

  test("private-key creates a private-key wallet", () => {
    const wallet = createWallet("private-key", PASSWORD, "New");
    expect(wallet.meta).toEqual(privateKeyMeta());
    const secret = decryptSecret(wallet, PASSWORD);
    expect(secret.type).toBe("private-key");
    expect<unknown>(parsePrivateKey(secretToString(secret))).toBe(secretToString(secret));
    expect<unknown>(decryptWalletToAccount(wallet, PASSWORD).address).toBe(wallet.address);
  });

  test("creates a different wallet each time", () => {
    const a = createWallet("private-key", PASSWORD, "A");
    const b = createWallet("private-key", PASSWORD, "B");
    expect(a.address).not.toBe(b.address);
  });
});

describe("encryptSecretPhrase", () => {
  let wallet: WalletKeystore;
  beforeAll(() => {
    wallet = encryptSecretPhrase(PHRASE, PASSWORD, "Main");
  });

  test("writes the current metadata, name and address", () => {
    expect(wallet.meta).toEqual(secretPhraseMeta());
    expect(wallet.name).toBe("Main");
    expect(wallet.address).toBe(ADDRESS);
  });

  test("produces a v3 keystore", () => {
    expect(wallet.version).toBe(3);
    expect(wallet.crypto.kdf).toBe("pbkdf2");
  });

  test("decrypts back to the same phrase and account", () => {
    expect(decryptSecret(wallet, PASSWORD)).toEqual({ type: "secret-phrase", phrase: PHRASE });
    expect(decryptWalletToAccount(wallet, PASSWORD).address).toBe(ADDRESS);
  });
});

describe("encryptPrivateKey", () => {
  test("writes private-key metadata and decrypts back to the key and account", () => {
    const wallet = encryptPrivateKey(PRIVATE_KEY, PASSWORD, "Key");
    expect(wallet.meta).toEqual(privateKeyMeta());
    expect(wallet.address).toBe(ADDRESS);
    expect(decryptSecret(wallet, PASSWORD)).toEqual({ type: "private-key", privateKey: PRIVATE_KEY });
    expect(decryptWalletToAccount(wallet, PASSWORD).address).toBe(ADDRESS);
  });
});

describe("importWallet", () => {
  test("imports a private key as a private-key wallet", () => {
    const wallet = importWallet(PRIVATE_KEY.slice(2), PASSWORD, "Key");
    expect(wallet.meta).toEqual(privateKeyMeta());
    expect(wallet.address).toBe(ADDRESS);
  });

  test("imports anything else as a secret-phrase wallet", () => {
    const wallet = importWallet(PHRASE, PASSWORD, "Phrase");
    expect(wallet.meta).toEqual(secretPhraseMeta());
    expect(wallet.address).toBe(ADDRESS);
  });

  test("throws on a key-shaped secret that isn't a valid key", () => {
    expect(() => importWallet(CURVE_ORDER, PASSWORD, "Bad")).toThrow(/valid private key/);
  });
});

describe("decryptSecret", () => {
  test("a keystore without metadata holding 32 bytes is a private key", () => {
    expect(decryptSecret(quickKeystore(PRIVATE_KEY), PASSWORD)).toEqual({ type: "private-key", privateKey: PRIVATE_KEY });
  });

  test("a keystore without metadata holding a phrase is a secret phrase", () => {
    expect(decryptSecret(quickKeystore(Bytes.fromString(PHRASE)), PASSWORD)).toEqual({
      type: "secret-phrase",
      phrase: PHRASE,
    });
  });

  test("a legacy record is a secret phrase", () => {
    const legacy = quickRecord({ type: "password-keystore-seedphrase", note: "", umVersion: "0.0.1" });
    expect(decryptSecret(legacy, PASSWORD)).toEqual({ type: "secret-phrase", phrase: PHRASE });
  });

  test("throws on a record type this app doesn't know", () => {
    const hardware = quickRecord({ walletVersion: 1, type: "hardware", note: "" });
    expect(() => decryptSecret(hardware, PASSWORD)).toThrow(/doesn't support/);
  });

  test("throws on a wrong password", () => {
    expect(() => decryptSecret(quickRecord(secretPhraseMeta()), "wrong")).toThrow("Wrong password.");
    expect(() => decryptSecret(quickPrivateKeyRecord(), "wrong")).toThrow("Wrong password.");
  });
});

describe("decryptWalletToAccount", () => {
  test("unlocks a current secret-phrase record", () => {
    expect(decryptWalletToAccount(quickRecord(secretPhraseMeta()), PASSWORD).address).toBe(ADDRESS);
  });

  test("unlocks a private-key record", () => {
    expect(decryptWalletToAccount(quickPrivateKeyRecord(), PASSWORD).address).toBe(ADDRESS);
  });

  test("unlocks a 24-word phrase", () => {
    const address = mnemonicToAccount(PHRASE_24).address;
    const wallet = quickRecord(secretPhraseMeta(), PHRASE_24, address);
    expect(decryptWalletToAccount(wallet, PASSWORD).address).toBe(address);
  });

  test("unlocks a legacy record on the default path", () => {
    const legacy = quickRecord({ type: "password-keystore-seedphrase", note: "", umVersion: "0.0.1" });
    expect(decryptWalletToAccount(legacy, PASSWORD).address).toBe(ADDRESS);
  });

  test("derives on the record's path", () => {
    const path = "m/44'/60'/0'/0/1";
    const address = mnemonicToAccount(PHRASE, { path }).address;
    const wallet = quickRecord({ ...secretPhraseMeta(), path }, PHRASE, address);
    expect(decryptWalletToAccount(wallet, PASSWORD).address).toBe(address);
  });

  test("accepts a lowercase stored address", () => {
    const wallet = quickRecord(secretPhraseMeta(), PHRASE, ADDRESS.toLowerCase());
    expect(decryptWalletToAccount(wallet, PASSWORD).address).toBe(ADDRESS);
  });

  test("throws on a wrong password", () => {
    expect(() => decryptWalletToAccount(quickRecord(secretPhraseMeta()), "wrong")).toThrow();
  });

  test("throws when the secret doesn't derive the record's address", () => {
    const wallet = quickRecord(secretPhraseMeta(), PHRASE, mnemonicToAccount(PHRASE_24).address);
    expect(() => decryptWalletToAccount(wallet, PASSWORD)).toThrow(/doesn't match its address/);
  });

});

// BIP-39's own test vector (trezor/python-mnemonic, vectors.json): this phrase
// with the passphrase "TREZOR" makes this seed.
const VECTOR_PHRASE = `${"abandon ".repeat(11)}about`;
const VECTOR_SEED =
  "0xc55257c360c07c72029aebc1b53c05ed0362ada38ead3e3e9efa3708e53495531f09a6987599d18264c1e1c92f2cf141630c7a3c4ab7c81b2f001698e7463b04";
const VECTOR_ROOT = HDKey.fromMasterSeed(Bytes.fromHex(VECTOR_SEED));
const VECTOR_ADDRESS = hdKeyToAccount(VECTOR_ROOT).address;

describe("hidden wallets (a passphrase, the Trezor way)", () => {
  const base = () => quickRecord(secretPhraseMeta(), VECTOR_PHRASE, mnemonicToAccount(VECTOR_PHRASE).address);

  test("opens the phrase with the passphrase as BIP-39 says, for the session only", async () => {
    const wallet = base();
    const hidden = (await openHiddenWallet(wallet, PASSWORD, "TREZOR")) as WalletKeystore;

    expect(hidden.address).toBe(VECTOR_ADDRESS);
    expect(hidden.id).not.toBe(wallet.id);
    expect(hidden.meta).toEqual(secretPhraseMeta({ hasPassphrase: true }));
    expect(hidden.crypto).toEqual(wallet.crypto);
    expect(walletLabel(hidden)).toBe("Test · Hidden");
    // The passphrase stays in memory for the session, not in the record.
    expect(sessionPassphrase(hidden.id)).toBe("TREZOR");
    expect(JSON.stringify(hidden)).not.toContain("TREZOR");
    forgetSessionSecrets(hidden.id);
  });

  test("signs with the password alone while open, and not once closed", async () => {
    const hidden = await openHiddenWallet(base(), PASSWORD, "TREZOR");
    expect((await unlockWallet(hidden, PASSWORD)).address).toBe(VECTOR_ADDRESS);
    await expect(unlockWallet(hidden, "wrong")).rejects.toThrow("Wrong password.");
    forgetSessionSecrets(hidden.id);
    await expect(unlockWallet(hidden, PASSWORD)).rejects.toThrow(/needs its passphrase/);
    // A passphrase given directly still works, and a different one doesn't.
    expect((await unlockWallet(hidden, PASSWORD, "TREZOR")).address).toBe(VECTOR_ADDRESS);
    await expect(unlockWallet(hidden, PASSWORD, "trezor")).rejects.toThrow(/opens a different wallet/);
  });

  test("every passphrase opens some wallet, exactly as typed", async () => {
    const a = await openHiddenWallet(base(), PASSWORD, "TREZOR");
    const b = await openHiddenWallet(base(), PASSWORD, "TREZOR ");
    expect(a.address).not.toBe(b.address);
    forgetSessionSecrets(a.id);
    forgetSessionSecrets(b.id);
  });

  test("opens on the base wallet's account", async () => {
    const path = "m/44'/60'/0'/0/1";
    const wallet = quickRecord(secretPhraseMeta({ path }), VECTOR_PHRASE, mnemonicToAccount(VECTOR_PHRASE, { path }).address);
    const hidden = await openHiddenWallet(wallet, PASSWORD, "TREZOR");
    expect(hidden.address).toBe(hdKeyToAccount(VECTOR_ROOT, { addressIndex: 1 }).address);
    expect(walletLabel(hidden)).toBe("Test · Account 2 · Hidden");
    forgetSessionSecrets(hidden.id);
  });

  test("needs a passphrase, the right password, and a saved phrase", async () => {
    await expect(openHiddenWallet(base(), PASSWORD, "")).rejects.toThrow(/Enter a passphrase/);
    await expect(openHiddenWallet(base(), "wrong", "TREZOR")).rejects.toThrow("Wrong password.");
    expect(canOpenHiddenWallet(quickPrivateKeyRecord())).toBe(false);
    await expect(openHiddenWallet(quickPrivateKeyRecord(), PASSWORD, "x")).rejects.toThrow(/saved secret phrase/);
    // No hidden wallet inside a hidden wallet.
    const hidden = await openHiddenWallet(base(), PASSWORD, "TREZOR");
    expect(canOpenHiddenWallet(hidden)).toBe(false);
    forgetSessionSecrets(hidden.id);
  });

  test("reveals the phrase alone: the passphrase isn't part of it", async () => {
    const hidden = await openHiddenWallet(base(), PASSWORD, "TREZOR");
    expect(await revealWalletSecret(hidden, PASSWORD)).toEqual({ type: "secret-phrase", phrase: VECTOR_PHRASE });
    forgetSessionSecrets(hidden.id);
  });

  test("saved wallets never have a passphrase", () => {
    expect(createWallet("12-words", PASSWORD, "New").meta).toMatchObject({ hasPassphrase: false });
    expect(importWallet(PHRASE, PASSWORD, "Imported").meta).toMatchObject({ hasPassphrase: false });
    expect(createWalletFromDice("12-words", "d16", "0".repeat(32), PASSWORD, "Dice").meta).toMatchObject({
      hasPassphrase: false,
    });
  });

  test("a saved record with a passphrase (from another app) asks for it, and checks it", () => {
    const wallet = quickRecord(secretPhraseMeta({ hasPassphrase: true }), VECTOR_PHRASE, VECTOR_ADDRESS);
    expect(() => decryptWalletToAccount(wallet, PASSWORD)).toThrow(/needs its passphrase/);
    expect(() => decryptWalletToAccount(wallet, PASSWORD, "TREZOR ")).toThrow(/opens a different wallet/);
    expect(decryptWalletToAccount(wallet, PASSWORD, "TREZOR").address).toBe(VECTOR_ADDRESS);
  });

  test("a wallet without a passphrase ignores one", () => {
    expect(decryptWalletToAccount(quickRecord(secretPhraseMeta()), PASSWORD, "anything").address).toBe(ADDRESS);
  });

  test("checking access before a delete needs only the password", async () => {
    await expect(checkWalletAccess(base(), PASSWORD)).resolves.toBeUndefined();
    await expect(checkWalletAccess(base(), "wrong")).rejects.toThrow("Wrong password.");
  });
});

describe("more accounts", () => {
  // Hardhat's second and third test accounts: PHRASE's accounts 2 and 3.
  const ACCOUNT_2 = "0x70997970C51812dc3A010C7d01b50e0d17dc79C8";
  const ACCOUNT_3 = "0x3C44CdDdB6a900fa2b585dd299e03d12FA4293BC";

  test("the next account is the lowest one not on the device, on MetaMask's paths", () => {
    expect(nextAccountPath(PHRASE, "", [])).toEqual({ index: 0, path: "m/44'/60'/0'/0/0", address: ADDRESS });
    expect(nextAccountPath(PHRASE, "", [ADDRESS.toLowerCase()])).toEqual({
      index: 1,
      path: "m/44'/60'/0'/0/1",
      address: ACCOUNT_2,
    });
    // A gap is filled first.
    expect(nextAccountPath(PHRASE, "", [ADDRESS, ACCOUNT_3]).address).toBe(ACCOUNT_2);
  });

  test("adds a record with the same keystore and name, and the account's path and address", async () => {
    const wallet = quickRecord(secretPhraseMeta());
    const added = (await addWalletAccount(wallet, [wallet.address], PASSWORD)) as WalletKeystore;

    expect(added.address).toBe(ACCOUNT_2);
    expect(added.meta).toEqual({ ...secretPhraseMeta(), path: "m/44'/60'/0'/0/1" });
    expect(added.name).toBe("Test");
    expect(added.id).not.toBe(wallet.id);
    expect(added.crypto).toEqual(wallet.crypto);
    expect(sharesSecret(added, wallet)).toBe(true);
    expect(walletLabel(added)).toBe("Test · Account 2");
    expect(walletLabel(wallet)).toBe("Test");

    // The new record opens on its own, with the same password.
    expect(decryptWalletToAccount(added, PASSWORD).address).toBe(ACCOUNT_2);
    const third = await addWalletAccount(added, [wallet.address, added.address], PASSWORD);
    expect(third.address).toBe(ACCOUNT_3);
  });

  test("other paths: Ledger Live, Ledger legacy and typed templates", () => {
    const at = (path: string) => mnemonicToAccount(PHRASE, { path: path as `m/44'/60'/${string}` }).address;
    // Ledger Live's first account is the standard first account.
    expect(nextAccountPath(PHRASE, "", [], "m/44'/60'/{n}'/0/0")).toEqual({ index: 0, path: "m/44'/60'/0'/0/0", address: ADDRESS });
    expect(nextAccountPath(PHRASE, "", [ADDRESS], "m/44'/60'/{n}'/0/0")).toEqual({
      index: 1,
      path: "m/44'/60'/1'/0/0",
      address: at("m/44'/60'/1'/0/0"),
    });
    // A path without {n} is one account.
    expect(nextAccountPath(PHRASE, "", [], "m/44'/60'/0'/0/9").address).toBe(at("m/44'/60'/0'/0/9"));
    expect(() => nextAccountPath(PHRASE, "", [at("m/44'/60'/0'/0/9")], "m/44'/60'/0'/0/9")).toThrow(/already saved/);
  });

  test("browses a phrase's accounts on any template, from any number", () => {
    expect(phraseAccounts(PHRASE, "", "m/44'/60'/0'/0/{n}", 0, 3).map((a) => a.address)).toEqual([ADDRESS, ACCOUNT_2, ACCOUNT_3]);
    expect(phraseAccounts(PHRASE, "", "m/44'/60'/0'/0/{n}", 1, 2)).toEqual([
      { index: 1, path: "m/44'/60'/0'/0/1", address: ACCOUNT_2 },
      { index: 2, path: "m/44'/60'/0'/0/2", address: ACCOUNT_3 },
    ]);
    const legacy = phraseAccounts(PHRASE, "", "m/44'/60'/0'/{n}", 40, 2);
    expect(legacy.map((a) => a.path)).toEqual(["m/44'/60'/0'/40", "m/44'/60'/0'/41"]);
    expect(legacy[1]!.address).toBe(mnemonicToAccount(PHRASE, { path: "m/44'/60'/0'/41" as `m/44'/60'/${string}` }).address);
    expect(phraseAccounts(PHRASE, "", "m/44'/60'/5'/0/9", 0, 10)).toHaveLength(1);
  });

  test("an account record for a picked path, and the next account on a scheme", async () => {
    const wallet = quickRecord(secretPhraseMeta());
    const picked = accountRecord(wallet, "m/44'/60'/0'/7", "0x0000000000000000000000000000000000000007") as WalletKeystore;
    expect(picked.meta).toEqual({ ...secretPhraseMeta(), path: "m/44'/60'/0'/7" });
    expect(picked.crypto).toEqual(wallet.crypto);
    expect(walletLabel(picked)).toBe("Test · Ledger legacy 8");
    expect(() => accountRecord(wallet, "m/44'/60'/x", ADDRESS)).toThrow(/isn't a derivation path/);
    expect(() => accountRecord(quickPrivateKeyRecord(), "m/44'/60'/0'/0/1", ADDRESS)).toThrow(/saved secret phrase/);

    const live = await addWalletAccount(wallet, [ADDRESS], PASSWORD, "m/44'/60'/{n}'/0/0");
    expect(walletLabel(live)).toBe("Test · Ledger Live 2");
    expect(decryptWalletToAccount(live as WalletKeystore, PASSWORD).address).toBe(live.address as Hex);
  });

  test("a hidden wallet's accounts aren't saved", async () => {
    const hidden = await openHiddenWallet(quickRecord(secretPhraseMeta()), PASSWORD, "TREZOR");
    expect(canAddAccounts(hidden)).toBe(false);
    await expect(addWalletAccount(hidden, [], PASSWORD)).rejects.toThrow(/saved secret phrase/);
    forgetSessionSecrets(hidden.id);
  });

  test("a legacy wallet's new account gets current metadata", async () => {
    const legacy = quickRecord({ type: "password-keystore-seedphrase", note: "", umVersion: "0.0.1" });
    const added = await addWalletAccount(legacy, [ADDRESS], PASSWORD);
    expect(added.meta).toEqual(secretPhraseMeta({ path: "m/44'/60'/0'/0/1" }));
  });

  test("a private key has only one account", async () => {
    const wallet = quickPrivateKeyRecord();
    expect(canAddAccounts(wallet)).toBe(false);
    await expect(addWalletAccount(wallet, [], PASSWORD)).rejects.toThrow(/saved secret phrase/);
  });

  test("wrong password", async () => {
    await expect(addWalletAccount(quickRecord(secretPhraseMeta()), [ADDRESS], "wrong")).rejects.toThrow(
      "Wrong password.",
    );
  });

  test("a wallet saved by a newer app gets no accounts", () => {
    expect(canAddAccounts(quickRecord({ ...secretPhraseMeta(), walletVersion: 2 }))).toBe(false);
  });

  test("records share a secret only with the same keystore or passkey", () => {
    const a = quickRecord(secretPhraseMeta());
    const b = quickRecord(secretPhraseMeta());
    expect(sharesSecret(a, a)).toBe(true);
    // The same phrase imported twice is two keystores.
    expect(sharesSecret(a, b)).toBe(false);

    const passkey = { id: "1", meta: { walletVersion: 1, type: "passkey", credentialId: "0x01" } } as unknown as PasskeyWallet;
    const samePasskey = { ...passkey, id: "2" } as PasskeyWallet;
    const otherPasskey = { ...passkey, meta: { ...passkey.meta, credentialId: "0x02" } } as PasskeyWallet;
    expect(sharesSecret(passkey, samePasskey)).toBe(true);
    expect(sharesSecret(passkey, otherPasskey)).toBe(false);
    expect(sharesSecret(passkey, a)).toBe(false);

    // A type this app doesn't know, without a keystore.
    const unknown = { id: "3", meta: { walletVersion: 1, type: "watch-only" } } as unknown as WalletKeystore;
    expect(sharesSecret(unknown, unknown)).toBe(false);
    expect(sharesSecret(a, unknown)).toBe(false);
  });
});
