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

// ── Derivation paths ─────────────────────────────────────────────────────────
//
// A secret phrase has accounts on any BIP-32 path. Apps offer the standard
// one, Ledger's two, and paths the user types, all as templates where {n} is
// the account number counting from 0. See "Other derivation paths" in
// docs/wallet-format.md.

export type DerivationScheme = "standard" | "ledger-live" | "ledger-legacy";

export const DERIVATION_SCHEMES: Record<DerivationScheme, { name: string; template: string; usedBy: string }> = {
  standard: { name: "Standard", template: "m/44'/60'/0'/0/{n}", usedBy: "MetaMask, Rabby, Trezor and most wallets" },
  "ledger-live": { name: "Ledger Live", template: "m/44'/60'/{n}'/0/0", usedBy: "Ledger Live" },
  "ledger-legacy": { name: "Ledger legacy", template: "m/44'/60'/0'/{n}", usedBy: "Ledger's old Chrome app, MyEtherWallet and MyCrypto" },
};

/** BIP-32 indexes from here on are hardened; written indexes stay below it. */
const HARDENED_OFFSET = 0x80000000;
const PATH_SHAPE = /^m(\/(0|[1-9][0-9]*)'?)+$/;

/** Whether `path` is a BIP-32 path a record can have: m/ then 1 to 10 indexes below 2^31, each hardened (') or not. */
export function isDerivationPath(path: string): boolean {
  if (!PATH_SHAPE.test(path)) return false;
  const indexes = path.split("/").slice(1);
  return indexes.length <= 10 && indexes.every((index) => Number.parseInt(index, 10) < HARDENED_OFFSET);
}

/**
 * The template for `text`: a scheme's name ("ledger-live"), or a BIP-32 path
 * with at most one {n} where the account number goes ("m/44'/60'/1'/0/{n}").
 * A path without {n} is a single account. Undefined when it's neither.
 */
export function derivationTemplate(text: string): string | undefined {
  const trimmed = text.trim();
  if (Object.hasOwn(DERIVATION_SCHEMES, trimmed)) return DERIVATION_SCHEMES[trimmed as DerivationScheme].template;
  if (trimmed.split("{n}").length > 2) return undefined;
  return isDerivationPath(trimmed.replace("{n}", "0")) ? trimmed : undefined;
}

/** The path of account `index` on a template. */
export function templatePath(template: string, index: number): string {
  if (!Number.isSafeInteger(index) || index < 0) throw new Error("An account number is a whole number from 0.");
  const path = template.replace("{n}", String(index));
  if (!isDerivationPath(path)) throw new Error(`Account ${index} is past the end of ${template}.`);
  return path;
}

/** The account index of `path` on a template, or undefined when the path isn't on it. */
export function templateIndex(template: string, path: string): number | undefined {
  const parts = template.split("{n}");
  if (parts.length === 1) return path === template ? 0 : undefined;
  const [before = "", after = ""] = parts;
  if (!path.startsWith(before) || !path.endsWith(after)) return undefined;
  const digits = path.slice(before.length, path.length - after.length);
  return /^(0|[1-9][0-9]*)$/.test(digits) && isDerivationPath(path) ? Number(digits) : undefined;
}

/**
 * The scheme a path is on and its account index there, or undefined for a path
 * on none. The schemes meet at m/44'/60'/0'/0/0, the standard first account.
 */
export function pathAccount(path: string): { scheme: DerivationScheme; index: number } | undefined {
  for (const scheme of Object.keys(DERIVATION_SCHEMES) as DerivationScheme[]) {
    const index = templateIndex(DERIVATION_SCHEMES[scheme].template, path);
    if (index !== undefined) return { scheme, index };
  }
  return undefined;
}

/** How a label names the account on `path`: "" for the first account, "Account 2", "Ledger Live 3", or the path itself. */
export function pathLabel(path: string): string {
  const account = pathAccount(path);
  if (!account) return path;
  if (account.scheme === "standard") return account.index === 0 ? "" : `Account ${account.index + 1}`;
  return `${DERIVATION_SCHEMES[account.scheme].name} ${account.index + 1}`;
}

/**
 * Metadata for a new secret-phrase wallet: by default the first account (the
 * default path). Saved records never have a passphrase; `hasPassphrase` is for
 * a hidden wallet open for the session.
 */
export function secretPhraseMeta({
  path = DEFAULT_DERIVATION_PATH,
  hasPassphrase: passphrase = false,
}: { path?: string; hasPassphrase?: boolean } = {}): SecretPhraseMeta {
  return {
    walletVersion: WALLET_VERSION,
    type: "secret-phrase",
    path,
    hasPassphrase: passphrase,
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
 * "Main · Account 2" for the accounts after it, which share the name,
 * "Main · Ledger Live 3" or the path for accounts on other paths, and
 * "· Hidden" for a hidden wallet.
 */
export function walletLabel(wallet: Wallet): string {
  const path = walletPath(wallet);
  const account = path === undefined ? "" : pathLabel(path);
  const label = account ? `${wallet.name} · ${account}` : wallet.name;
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
