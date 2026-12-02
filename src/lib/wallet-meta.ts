import type {
  PasskeyWallet,
  PrivateKeyMeta,
  SecretPhraseMeta,
  ShamirWallet,
  Wallet,
  WalletSecret,
  WalletType,
} from "@/types/wallet";

// Wallet record format: see docs/wallet-format.md. Keep this file identical
// across the ETHnym apps.

/** The record version this app reads and writes. */
export const WALLET_VERSION = 1;

/** The wallet types this app can unlock. Shamir wallets are never saved, only opened. */
export const WALLET_TYPES: readonly WalletType[] = ["secret-phrase", "private-key", "passkey", "shamir-shares"];

/** BIP-44 path of the first Ethereum account; viem's mnemonicToAccount uses it. */
export const DEFAULT_DERIVATION_PATH = "m/44'/60'/0'/0/0";

const ACCOUNT_PATH = /^m\/44'\/60'\/0'\/0\/(0|[1-9][0-9]*)$/;

/**
 * The BIP-44 path of account `index`, 0 being the first: m/44'/60'/0'/0/index,
 * the accounts MetaMask, Rabby and most Ethereum wallets show for a phrase.
 */
export function accountPath(index: number): string {
  return `m/44'/60'/0'/0/${index}`;
}

/** The account index of a path accountPath() makes, or undefined for any other path. */
export function pathAccountIndex(path: string): number | undefined {
  const match = ACCOUNT_PATH.exec(path);
  return match ? Number(match[1]) : undefined;
}

/**
 * Metadata for a new secret-phrase wallet: by default the first account (the
 * default path). Saved records never have a passphrase; `hasPassphrase` is for
 * a hidden wallet open for the session.
 */
export function secretPhraseMeta({
  path = DEFAULT_DERIVATION_PATH,
  hasPassphrase = false,
}: { path?: string; hasPassphrase?: boolean } = {}): SecretPhraseMeta {
  return {
    walletVersion: WALLET_VERSION,
    type: "secret-phrase",
    path,
    hasPassphrase,
    note: "BIP-39 secret phrase, encrypted with the wallet password (Ethereum v3 keystore).",
  };
}

/** Metadata for a new private-key wallet. */
export function privateKeyMeta(): PrivateKeyMeta {
  return {
    walletVersion: WALLET_VERSION,
    type: "private-key",
    note: "Private key, encrypted with the wallet password (Ethereum v3 keystore).",
  };
}

/** A record's walletVersion; anything but an integer means legacy (0). */
function recordVersion(record: Pick<Wallet, "meta">): number {
  const { walletVersion } = record.meta;
  return Number.isInteger(walletVersion) ? (walletVersion as number) : 0;
}

/**
 * What kind of wallet a record is, or undefined if this app doesn't know its
 * type. Legacy records are all secret-phrase wallets.
 */
export function walletType(record: Pick<Wallet, "meta">): WalletType | undefined {
  if (recordVersion(record) === 0) return "secret-phrase";
  const { type } = record.meta;
  return (WALLET_TYPES as readonly string[]).includes(type) ? (type as WalletType) : undefined;
}

/** Whether a record is a passkey wallet, whose secret lives in a passkey. */
export function isPasskeyWallet(wallet: Wallet): wallet is PasskeyWallet {
  return walletType(wallet) === "passkey";
}

/** Whether a wallet is a Shamir wallet, opened from SLIP-39 shares for the session. */
export function isShamirWallet(wallet: Wallet): wallet is ShamirWallet {
  return walletType(wallet) === "shamir-shares";
}

/** Whether a wallet opens with a password: one whose secret is in a keystore. */
export function needsPassword(wallet: Wallet): boolean {
  return !isPasskeyWallet(wallet) && !isShamirWallet(wallet);
}

/**
 * The kind of secret a wallet holds, or undefined for a Shamir wallet (whose
 * backup is its shares) or a type this app doesn't know.
 */
export function walletSecretType(wallet: Wallet): WalletSecret["type"] | undefined {
  if (isPasskeyWallet(wallet)) return wallet.meta.kind === "private-key" ? "private-key" : "secret-phrase";
  const type = walletType(wallet);
  return type === "secret-phrase" || type === "private-key" ? type : undefined;
}

/** Whether a wallet's seed includes a passphrase: a hidden wallet, which is never saved. */
export function hasPassphrase(wallet: Wallet): boolean {
  return "hasPassphrase" in wallet.meta && wallet.meta.hasPassphrase === true;
}

/** The derivation path of a wallet's address, or undefined for a private key. */
export function walletPath(wallet: Wallet): string | undefined {
  if (isShamirWallet(wallet)) return wallet.meta.path;
  if (walletSecretType(wallet) !== "secret-phrase") return undefined;
  return ("path" in wallet.meta && wallet.meta.path) || DEFAULT_DERIVATION_PATH;
}

/** The wallet's account index on the usual Ethereum path, or undefined if it has no such path. */
export function walletAccountIndex(wallet: Wallet): number | undefined {
  const path = walletPath(wallet);
  return path === undefined ? undefined : pathAccountIndex(path);
}

/**
 * The wallet's name as shown: the name alone for a wallet's first account,
 * "Main · Account 2" for the accounts after it, which share the name, and
 * "· Hidden" for a hidden wallet.
 */
export function walletLabel(wallet: Wallet): string {
  const index = walletAccountIndex(wallet);
  const label = index ? `${wallet.name} · Account ${index + 1}` : wallet.name;
  return hasPassphrase(wallet) ? `${label} · Hidden` : label;
}

/** What kind of wallet a session wallet is, for saying what's open: "Hidden wallet", "Shamir wallet"… */
export function sessionWalletKind(wallet: Wallet): string {
  if (hasPassphrase(wallet)) return "Hidden wallet";
  if (isShamirWallet(wallet)) return "Shamir wallet";
  if (isPasskeyWallet(wallet)) return "Passkey wallet";
  return "Wallet";
}

/**
 * Compares a record with the version this app knows. An "outdated" record can
 * be upgraded; a "newer" one was saved by a newer app, or has a type this app
 * doesn't know, and must be left as it is.
 */
export function walletRecordStatus(wallet: Wallet): "current" | "outdated" | "newer" {
  const version = recordVersion(wallet);
  if (version > WALLET_VERSION || walletType(wallet) === undefined) return "newer";
  return version < WALLET_VERSION ? "outdated" : "current";
}

/**
 * Upgrades an outdated record to WALLET_VERSION.
 *
 * Version 0 → 1: every legacy wallet is a secret phrase on the default path,
 * so no password is needed, and none of the legacy metadata (type, note,
 * umVersion) carries over. Passkey wallets start at version 1.
 */
export function upgradeWalletRecord(wallet: Wallet): Wallet {
  if (isPasskeyWallet(wallet) || isShamirWallet(wallet)) return wallet;
  return { ...wallet, meta: secretPhraseMeta() };
}
