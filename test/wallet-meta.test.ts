/**
 * Tests for the wallet record format rules in docs/wallet-format.md.
 */
import { describe, test, expect } from "bun:test";
import {
  WALLET_VERSION,
  DEFAULT_DERIVATION_PATH,
  DERIVATION_SCHEMES,
  accountPath,
  derivationTemplate,
  hasPassphrase,
  isDerivationPath,
  pathAccount,
  pathLabel,
  templateIndex,
  templatePath,
  isShamirWallet,
  needsPassword,
  pathAccountIndex,
  privateKeyMeta,
  secretPhraseMeta,
  walletAccountIndex,
  walletLabel,
  walletPath,
  walletRecordStatus,
  walletSecretType,
  walletType,
  upgradeWalletRecord,
} from "@/lib/wallet-meta";
import type { WalletKeystore } from "@/types/wallet";

const KEYSTORE = {
  crypto: {
    cipher: "aes-128-ctr",
    ciphertext: "00",
    cipherparams: { iv: "00" },
    kdf: "pbkdf2",
    kdfparams: { c: 262144, dklen: 32, prf: "hmac-sha256", salt: "00" },
    mac: "00",
  },
  id: "8040b190-c567-4e54-a229-17bd073e4c2a",
  version: 3,
  name: "Main",
  address: "0xf39Fd6e51aad88F6F4ce6aB8827279cffFb92266",
};

function record(meta: Record<string, unknown>): WalletKeystore {
  return { ...KEYSTORE, meta } as unknown as WalletKeystore;
}

// Legacy records as each app wrote them before walletVersion existed.
const LEGACY_WEB = record({
  type: "password-keystore-seedphrase",
  note: "the 12 words secret phrase (aka mnemonic phrase) is encrypted with the password using the keystore encryption process",
  umVersion: "0.0.1",
});
const LEGACY_EXTENSION = record({
  type: "secret-phrase",
  note: "the 12 words secret phrase (aka mnemonic phrase) is encrypted with the password using the keystore encryption process",
});

describe("secretPhraseMeta", () => {
  test("describes a secret-phrase wallet on the default path", () => {
    const { note, ...meta } = secretPhraseMeta();
    expect(meta).toEqual({
      walletVersion: WALLET_VERSION,
      type: "secret-phrase",
      path: "m/44'/60'/0'/0/0",
      hasPassphrase: false,
    });
    expect(typeof note).toBe("string");
  });

  test("walletVersion is an integer", () => {
    expect(Number.isInteger(secretPhraseMeta().walletVersion)).toBe(true);
  });

  test("the default path is BIP-44's first Ethereum account", () => {
    expect(DEFAULT_DERIVATION_PATH).toBe("m/44'/60'/0'/0/0");
  });
});

describe("privateKeyMeta", () => {
  test("describes a private-key wallet, with no path or passphrase", () => {
    const { note, ...meta } = privateKeyMeta();
    expect(meta).toEqual({
      walletVersion: WALLET_VERSION,
      type: "private-key",
    });
    expect(typeof note).toBe("string");
  });
});

describe("walletType", () => {
  test("legacy records are secret-phrase wallets", () => {
    expect(walletType(LEGACY_WEB)).toBe("secret-phrase");
    expect(walletType(LEGACY_EXTENSION)).toBe("secret-phrase");
  });

  test("current records report their type", () => {
    expect(walletType(record(secretPhraseMeta()))).toBe("secret-phrase");
    expect(walletType(record(privateKeyMeta()))).toBe("private-key");
  });

  test("a type this app doesn't know is undefined", () => {
    expect(walletType(record({ walletVersion: WALLET_VERSION, type: "hardware", note: "" }))).toBeUndefined();
  });
});

describe("walletRecordStatus", () => {
  test("a current private-key record is current", () => {
    expect(walletRecordStatus(record(privateKeyMeta()))).toBe("current");
  });

  test("a record type this app doesn't know is treated as newer", () => {
    expect(walletRecordStatus(record({ walletVersion: WALLET_VERSION, type: "hardware", note: "" }))).toBe("newer");
  });

  test("legacy web and Swift records are outdated", () => {
    expect(walletRecordStatus(LEGACY_WEB)).toBe("outdated");
  });

  test("legacy extension and keystore-tool records are outdated", () => {
    expect(walletRecordStatus(LEGACY_EXTENSION)).toBe("outdated");
  });

  test("a record at the current version is current", () => {
    expect(walletRecordStatus(record(secretPhraseMeta()))).toBe("current");
  });

  test("a record from a newer app is newer", () => {
    expect(walletRecordStatus(record({ ...secretPhraseMeta(), walletVersion: WALLET_VERSION + 1 }))).toBe("newer");
  });

  test("a non-integer walletVersion counts as legacy", () => {
    expect(walletRecordStatus(record({ ...secretPhraseMeta(), walletVersion: "0.0.1" }))).toBe("outdated");
  });
});

describe("upgradeWalletRecord", () => {
  test("legacy records upgrade to the current metadata, without umVersion", () => {
    for (const legacy of [LEGACY_WEB, LEGACY_EXTENSION]) {
      const upgraded = upgradeWalletRecord(legacy);
      expect(upgraded.meta).toEqual(secretPhraseMeta());
      expect(upgraded.meta).not.toHaveProperty("umVersion");
      expect(walletRecordStatus(upgraded)).toBe("current");
    }
  });

  test("keeps the keystore, name and address", () => {
    const upgraded = upgradeWalletRecord(LEGACY_WEB);
    expect({ ...upgraded, meta: null }).toEqual({ ...LEGACY_WEB, meta: null });
  });

  test("does not modify the original record", () => {
    upgradeWalletRecord(LEGACY_WEB);
    expect(LEGACY_WEB.meta).toHaveProperty("umVersion", "0.0.1");
  });
});

describe("accounts", () => {
  test("account n is on m/44'/60'/0'/0/n, the first being the default path", () => {
    expect(accountPath(0)).toBe(DEFAULT_DERIVATION_PATH);
    expect(accountPath(4)).toBe("m/44'/60'/0'/0/4");
    expect(pathAccountIndex("m/44'/60'/0'/0/4")).toBe(4);
  });

  test("other paths have no account index", () => {
    expect(pathAccountIndex("m/44'/60'/1'/0/0")).toBeUndefined();
    expect(pathAccountIndex("m/44'/60'/0'/0/01")).toBeUndefined();
    expect(pathAccountIndex("m/44'/60'/0'/0/1'")).toBeUndefined();
  });

  test("the first account shows the name alone, the others their number", () => {
    expect(walletLabel(record(secretPhraseMeta()))).toBe("Main");
    expect(walletLabel(record(secretPhraseMeta({ path: accountPath(1) })))).toBe("Main · Account 2");
    expect(walletLabel(record(privateKeyMeta()))).toBe("Main");
    expect(walletLabel(record({ ...secretPhraseMeta(), path: "m/44'/60'/3'/0/0" }))).toBe("Main · Ledger Live 4");
    expect(walletLabel(LEGACY_WEB)).toBe("Main");
  });

  test("accounts on other paths name their scheme, or show the path", () => {
    const label = (path: string) => walletLabel(record({ ...secretPhraseMeta(), path }));
    expect(label("m/44'/60'/0'/0")).toBe("Main · Ledger legacy 1");
    expect(label("m/44'/60'/0'/6")).toBe("Main · Ledger legacy 7");
    expect(label("m/44'/60'/1'/0/0")).toBe("Main · Ledger Live 2");
    expect(label("m/44'/60'/1'/0/7")).toBe("Main · m/44'/60'/1'/0/7");
    expect(label("m/44'/1'/0'/0/0")).toBe("Main · m/44'/1'/0'/0/0");
    expect(walletLabel(record({ ...secretPhraseMeta({ hasPassphrase: true }), path: "m/44'/60'/2'/0/0" }))).toBe(
      "Main · Ledger Live 3 · Hidden",
    );
  });

  test("a wallet's path: the record's, the default for legacy records, none for a private key", () => {
    expect(walletPath(record(secretPhraseMeta({ path: accountPath(2) })))).toBe(accountPath(2));
    expect(walletPath(LEGACY_WEB)).toBe(DEFAULT_DERIVATION_PATH);
    expect(walletPath(record(privateKeyMeta()))).toBeUndefined();
    expect(walletAccountIndex(record(privateKeyMeta()))).toBeUndefined();
  });
});

describe("derivation paths", () => {
  test("a record's path is m/ then 1 to 10 indexes below 2^31, each hardened or not", () => {
    for (const path of ["m/0", "m/44'/60'/0'/0/0", "m/44'/60'/2147483647'", "m/1/2/3/4/5/6/7/8/9/10"]) {
      expect(isDerivationPath(path)).toBe(true);
    }
    for (const path of ["m", "m/", "44'/60'", "m/44'/60'/0'/0/01", "m/2147483648", "m/44h/60h", "m/1/2/3/4/5/6/7/8/9/10/11", "m/-1"]) {
      expect(isDerivationPath(path)).toBe(false);
    }
  });

  test("schemes put account n where those wallets do", () => {
    expect(templatePath(DERIVATION_SCHEMES.standard.template, 3)).toBe("m/44'/60'/0'/0/3");
    expect(templatePath(DERIVATION_SCHEMES["ledger-live"].template, 3)).toBe("m/44'/60'/3'/0/0");
    expect(templatePath(DERIVATION_SCHEMES["ledger-legacy"].template, 3)).toBe("m/44'/60'/0'/3");
    expect(templatePath(DERIVATION_SCHEMES.standard.template, 0)).toBe(accountPath(0));
  });

  test("a template is a scheme's name or a path with at most one {n}", () => {
    expect(derivationTemplate("ledger-live")).toBe("m/44'/60'/{n}'/0/0");
    expect(derivationTemplate(" m/44'/60'/1'/0/{n} ")).toBe("m/44'/60'/1'/0/{n}");
    expect(derivationTemplate("m/44'/60'/5'/0/9")).toBe("m/44'/60'/5'/0/9");
    expect(derivationTemplate("m/44'/60'/{n}'/0/{n}")).toBeUndefined();
    expect(derivationTemplate("m/44'/60'/x/{n}")).toBeUndefined();
    expect(derivationTemplate("toString")).toBeUndefined();
  });

  test("account numbers past a template's end, or not whole, are refused", () => {
    expect(() => templatePath("m/44'/60'/{n}'/0/0", 2 ** 31)).toThrow(/past the end/);
    expect(() => templatePath("m/44'/60'/0'/0/{n}", -1)).toThrow(/whole number/);
    expect(() => templatePath("m/44'/60'/0'/0/{n}", 1.5)).toThrow(/whole number/);
  });

  test("a path's account number on a template, and its scheme", () => {
    expect(templateIndex("m/44'/60'/{n}'/0/0", "m/44'/60'/12'/0/0")).toBe(12);
    expect(templateIndex("m/44'/60'/{n}'/0/0", "m/44'/60'/12/0/0")).toBeUndefined();
    expect(templateIndex("m/44'/60'/5'/0/9", "m/44'/60'/5'/0/9")).toBe(0);
    expect(pathAccount("m/44'/60'/0'/0/0")).toEqual({ scheme: "standard", index: 0 });
    expect(pathAccount("m/44'/60'/4'/0/0")).toEqual({ scheme: "ledger-live", index: 4 });
    expect(pathAccount("m/44'/60'/0'/4")).toEqual({ scheme: "ledger-legacy", index: 4 });
    expect(pathAccount("m/44'/60'/1'/0/1")).toBeUndefined();
    expect(pathLabel("m/44'/60'/0'/0/0")).toBe("");
  });
});

describe("passphrase", () => {
  test("only a record that says so has one", () => {
    expect(hasPassphrase(record(secretPhraseMeta({ hasPassphrase: true })))).toBe(true);
    expect(hasPassphrase(record(secretPhraseMeta()))).toBe(false);
    expect(hasPassphrase(record(privateKeyMeta()))).toBe(false);
    expect(hasPassphrase(LEGACY_WEB)).toBe(false);
  });

  test("a hidden wallet's label says so", () => {
    expect(secretPhraseMeta({ hasPassphrase: true })).toMatchObject({ hasPassphrase: true, path: DEFAULT_DERIVATION_PATH });
    expect(walletLabel(record(secretPhraseMeta({ hasPassphrase: true })))).toBe("Main · Hidden");
    expect(walletLabel(record(secretPhraseMeta({ hasPassphrase: true, path: accountPath(2) })))).toBe(
      "Main · Account 3 · Hidden",
    );
  });
});

describe("Shamir wallets", () => {
  const shamir = record({
    walletVersion: 1,
    type: "shamir-shares",
    path: accountPath(1),
    hasPassphrase: false,
    note: "",
  });

  test("are a known type, with a path and no password or secret to reveal", () => {
    expect(walletType(shamir)).toBe("shamir-shares");
    expect(isShamirWallet(shamir)).toBe(true);
    expect(needsPassword(shamir)).toBe(false);
    expect(walletSecretType(shamir)).toBeUndefined();
    expect(walletPath(shamir)).toBe(accountPath(1));
    expect(walletLabel(shamir)).toBe("Main · Account 2");
    expect(upgradeWalletRecord(shamir)).toBe(shamir);
  });

  test("keystore wallets need a password", () => {
    expect(needsPassword(record(secretPhraseMeta()))).toBe(true);
    expect(needsPassword(record(privateKeyMeta()))).toBe(true);
    expect(isShamirWallet(record(secretPhraseMeta()))).toBe(false);
  });
});
