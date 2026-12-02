/**
 * Tests for the wallet record format rules in docs/wallet-format.md.
 */
import { describe, test, expect } from "bun:test";
import {
  WALLET_VERSION,
  DEFAULT_DERIVATION_PATH,
  accountPath,
  hasPassphrase,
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
    expect(secretPhraseMeta()).toEqual({
      walletVersion: WALLET_VERSION,
      type: "secret-phrase",
      path: "m/44'/60'/0'/0/0",
      hasPassphrase: false,
      note: expect.any(String),
    });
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
    expect(privateKeyMeta()).toEqual({
      walletVersion: WALLET_VERSION,
      type: "private-key",
      note: expect.any(String),
    });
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
    expect(walletLabel(record({ ...secretPhraseMeta(), path: "m/44'/60'/3'/0/0" }))).toBe("Main");
    expect(walletLabel(LEGACY_WEB)).toBe("Main");
  });

  test("a wallet's path: the record's, the default for legacy records, none for a private key", () => {
    expect(walletPath(record(secretPhraseMeta({ path: accountPath(2) })))).toBe(accountPath(2));
    expect(walletPath(LEGACY_WEB)).toBe(DEFAULT_DERIVATION_PATH);
    expect(walletPath(record(privateKeyMeta()))).toBeUndefined();
    expect(walletAccountIndex(record(privateKeyMeta()))).toBeUndefined();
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
