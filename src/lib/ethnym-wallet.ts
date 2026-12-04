import { Keystore, Bytes, Mnemonic } from "ox";
import type { Hex } from "viem";
import { mnemonicToSeedSync } from "@scure/bip39";
import {
  HDKey,
  generatePrivateKey,
  hdKeyToAccount,
  mnemonicToAccount,
  privateKeyToAccount,
} from "viem/accounts";
import type { PasskeyWallet, Wallet, WalletKeystore, WalletSecret } from "@/types/wallet";
import {
  DEFAULT_DERIVATION_PATH,
  accountPath,
  DERIVATION_SCHEMES,
  hasPassphrase,
  isDerivationPath,
  isPasskeyWallet,
  isShamirWallet,
  privateKeyMeta,
  secretPhraseMeta,
  templatePath,
  walletPath,
  walletRecordStatus,
  walletSecretType,
  walletType,
} from "@/lib/wallet-meta";
import { revealPasskeyWalletSecret, unlockPasskeyWallet } from "@/lib/passkey-wallet";
import { diceToWalletSecret, type Die } from "@/lib/dice-wallet";
import { rememberPassphrase, sessionPassphrase, shamirAccount } from "@/lib/session-secrets";

// Creating, encrypting and decrypting wallet records: see docs/wallet-format.md.
// Keep this file identical across the ETHnym apps. Components call these
// functions instead of using ox's Keystore or WebAuthn directly.

/** The kinds of wallet the Create form offers. */
export type NewWalletKind = "12-words" | "24-words" | "private-key";

const PRIVATE_KEY_SHAPE = /^(0x)?[0-9a-f]{64}$/i;

/** Whether `input` is shaped like a private key: 64 hex characters, with or without 0x. */
export function looksLikePrivateKey(input: string): boolean {
  return PRIVATE_KEY_SHAPE.test(input.trim());
}

/** Returns `input` as a 0x-prefixed private key, or undefined if it isn't a valid one. */
export function parsePrivateKey(input: string): Hex | undefined {
  if (!looksLikePrivateKey(input)) return undefined;
  const privateKey = `0x${input.trim().replace(/^0x/i, "").toLowerCase()}` as Hex;
  try {
    // Rejects keys outside the secp256k1 curve order, such as zero.
    privateKeyToAccount(privateKey);
    return privateKey;
  } catch {
    return undefined;
  }
}

/** The secret as text, for showing or copying. */
export function secretToString(secret: WalletSecret): string {
  return secret.type === "private-key" ? secret.privateKey : secret.phrase;
}

function sameAddress(a: string, b: string): boolean {
  return a.toLowerCase() === b.toLowerCase();
}

/**
 * Encrypts a secret phrase with a password into a wallet record, with the
 * address of the phrase's first account.
 */
export function encryptSecretPhrase(phrase: string, password: string, name: string): WalletKeystore {
  const address = mnemonicToAccount(phrase).address;
  const [key, opts] = Keystore.pbkdf2({ password });
  const encrypted = Keystore.encrypt(Bytes.fromString(phrase), key, opts);
  return { ...encrypted, meta: secretPhraseMeta(), name, address };
}

/**
 * Encrypts a private key with a password into a wallet record. The keystore
 * holds the raw 32-byte key, the standard Ethereum v3 layout.
 */
export function encryptPrivateKey(privateKey: Hex, password: string, name: string): WalletKeystore {
  const address = privateKeyToAccount(privateKey).address;
  const [key, opts] = Keystore.pbkdf2({ password });
  const encrypted = Keystore.encrypt(privateKey, key, opts);
  return { ...encrypted, meta: privateKeyMeta(), name, address };
}

function encryptSecret(secret: WalletSecret, password: string, name: string): WalletKeystore {
  return secret.type === "secret-phrase"
    ? encryptSecretPhrase(secret.phrase, password, name)
    : encryptPrivateKey(secret.privateKey, password, name);
}

/** Creates a new random wallet, encrypted with a password. */
export function createWallet(kind: NewWalletKind, password: string, name: string): WalletKeystore {
  if (kind === "private-key") return encryptPrivateKey(generatePrivateKey(), password, name);
  const phrase = Mnemonic.random(Mnemonic.english, { strength: kind === "24-words" ? 256 : 128 });
  return encryptSecretPhrase(phrase, password, name);
}

/**
 * Encrypts an imported secret with a password: a private key if `secret` is
 * shaped like one, otherwise a secret phrase. Throws on a key-shaped secret
 * that isn't a valid private key.
 */
export function importWallet(secret: string, password: string, name: string): WalletKeystore {
  if (!looksLikePrivateKey(secret)) return encryptSecretPhrase(secret, password, name);
  const privateKey = parsePrivateKey(secret);
  if (!privateKey) throw new Error("That isn't a valid private key.");
  return encryptPrivateKey(privateKey, password, name);
}

/**
 * Creates a wallet from dice rolls (see dice-wallet.ts), encrypted with a
 * password. Throws if the rolls aren't complete.
 */
export function createWalletFromDice(
  kind: NewWalletKind,
  die: Die,
  rolls: string,
  password: string,
  name: string,
): WalletKeystore {
  return encryptSecret(diceToWalletSecret(rolls, die, kind), password, name);
}

/**
 * Decrypts the secret in any v3 keystore. A wallet record's type says what the
 * secret is. A keystore without wallet metadata (from another Ethereum wallet,
 * for example) that holds exactly 32 bytes is a private key, the standard v3
 * layout; anything else is a secret phrase. Throws if the password is wrong or
 * the record's type is one this app doesn't know.
 */
export function decryptSecret(
  keystore: Keystore.Keystore & Partial<Pick<WalletKeystore, "meta">>,
  password: string,
): WalletSecret {
  let type: WalletSecret["type"] | undefined;
  if (keystore.meta) {
    const recordType = walletType({ meta: keystore.meta });
    if (recordType === "passkey") throw new Error("A passkey wallet has no keystore to decrypt.");
    if (recordType === "shamir-shares") throw new Error("A Shamir wallet has no keystore: its shares are the backup.");
    if (!recordType) throw new Error("This app doesn't support this wallet's type yet.");
    type = recordType;
  }

  const key = Keystore.toKey(keystore, { password });
  let plaintext: Hex;
  try {
    plaintext = Keystore.decrypt(keystore, key) as Hex;
  } catch {
    // The keystore's MAC doesn't match: almost always a wrong password.
    throw new Error("Wrong password.");
  }

  // 0x plus 64 hex characters is 32 bytes.
  type ??= plaintext.length === 66 ? "private-key" : "secret-phrase";
  return type === "private-key"
    ? { type, privateKey: plaintext }
    : { type, phrase: Bytes.toString(Bytes.fromHex(plaintext)) };
}

/**
 * The account a secret unlocks: a private key's, or a phrase's on `path`, with
 * the passphrase when there is one.
 */
function secretToAccount(secret: WalletSecret, path: string, passphrase?: string) {
  return secret.type === "private-key"
    ? privateKeyToAccount(secret.privateKey)
    : mnemonicToAccount(secret.phrase, {
        path: path as `m/44'/60'/${string}`,
        passphrase: passphrase || undefined,
      });
}

/**
 * Decrypts a keystore wallet and checks its account against the record's
 * address. A hidden wallet needs its passphrase too.
 */
function openKeystoreWallet(wallet: WalletKeystore, password: string, passphrase = "") {
  const hidden = hasPassphrase(wallet);
  if (hidden && !passphrase) throw new Error("This wallet needs its passphrase.");

  const secret = decryptSecret(wallet, password);
  const path = walletPath(wallet) ?? DEFAULT_DERIVATION_PATH;
  const account = secretToAccount(secret, path, hidden ? passphrase : undefined);
  if (!sameAddress(account.address, wallet.address)) {
    // Every passphrase opens some wallet, so a wrong one shows up only as a different address.
    throw new Error(
      hidden
        ? "That passphrase opens a different wallet, not this one."
        : "This wallet's secret doesn't match its address.",
    );
  }
  return { secret, account };
}

/**
 * Decrypts a wallet record and returns its account: from its private key, or
 * from its secret phrase on the record's path (with the passphrase, for a
 * hidden wallet). Throws if the password or passphrase is wrong, or if the
 * account isn't the record's address.
 */
export function decryptWalletToAccount(wallet: WalletKeystore, password: string, passphrase = "") {
  return openKeystoreWallet(wallet, password, passphrase).account;
}

/**
 * Unlocks any wallet for signing: a keystore wallet with its password, a
 * passkey wallet with its passkey (Face ID, Touch ID or device PIN), or an open
 * Shamir wallet from its master secret in memory. A hidden wallet uses the
 * passphrase it was opened with, unless one is given.
 */
export async function unlockWallet(wallet: Wallet, password: string, passphrase = "") {
  if (isShamirWallet(wallet)) {
    const account = shamirAccount(wallet);
    if (!sameAddress(account.address, wallet.address)) throw new Error("This wallet's secret doesn't match its address.");
    return account;
  }
  const effectivePassphrase = passphrase || sessionPassphrase(wallet.id) || "";
  return isPasskeyWallet(wallet)
    ? unlockPasskeyWallet(wallet, { passphrase: effectivePassphrase })
    : decryptWalletToAccount(wallet, password, effectivePassphrase);
}

/**
 * Returns a wallet's secret phrase or private key, for backup: from its
 * keystore with the password, or from its passkey. A passphrase isn't part of
 * the secret. A Shamir wallet's backup is its shares, so it has none to show.
 */
export async function revealWalletSecret(wallet: Wallet, password: string): Promise<WalletSecret> {
  if (isShamirWallet(wallet)) throw new Error("A Shamir wallet's backup is its shares.");
  // A hidden passkey wallet checks its address with the passphrase it was opened with.
  return isPasskeyWallet(wallet)
    ? revealPasskeyWalletSecret(wallet, { passphrase: sessionPassphrase(wallet.id) })
    : decryptSecret(wallet, password);
}

/**
 * Checks that the user can open a saved wallet, such as before deleting it:
 * its password decrypts the keystore, or its passkey unlocks. Throws if not.
 */
export async function checkWalletAccess(wallet: Wallet, password: string): Promise<void> {
  if (isShamirWallet(wallet)) throw new Error("A Shamir wallet isn't saved, so there's nothing to delete.");
  if (isPasskeyWallet(wallet)) await revealPasskeyWalletSecret(wallet);
  else decryptSecret(wallet, password);
}

// ── Hidden wallets ───────────────────────────────────────────────────────────
//
// A secret phrase with a BIP-39 passphrase (the 13th/25th word) is a different
// wallet, the way a Trezor's hidden wallets work. It's opened from a saved
// phrase wallet for the session and never saved, so nothing on the device
// shows it exists: under pressure, the saved wallet is all there is to see.

/** Whether a hidden wallet can be opened from this wallet: a saved secret phrase. */
export function canOpenHiddenWallet(wallet: Wallet): boolean {
  return (
    walletRecordStatus(wallet) !== "newer" &&
    !isShamirWallet(wallet) &&
    !hasPassphrase(wallet) &&
    walletSecretType(wallet) === "secret-phrase"
  );
}

/**
 * Opens the hidden wallet of a saved phrase wallet and a passphrase, on the
 * same account. Every passphrase opens a wallet, so a typo opens a different,
 * empty one. Returns a record for the session only: never save it. Its
 * passphrase is kept in memory (session-secrets.ts) until it's closed.
 */
export async function openHiddenWallet(wallet: Wallet, password: string, passphrase: string): Promise<Wallet> {
  if (!canOpenHiddenWallet(wallet)) throw new Error("A hidden wallet opens from a saved secret phrase.");
  if (!passphrase) throw new Error("Enter a passphrase. Without one, it's the wallet itself.");

  const secret = isPasskeyWallet(wallet)
    ? await revealPasskeyWalletSecret(wallet)
    : openKeystoreWallet(wallet as WalletKeystore, password).secret;
  const path = walletPath(wallet) ?? DEFAULT_DERIVATION_PATH;
  const address = secretToAccount(secret, path, passphrase).address;
  const id = crypto.randomUUID();
  rememberPassphrase(id, passphrase);

  if (isPasskeyWallet(wallet)) {
    const hidden: PasskeyWallet = { ...wallet, id, meta: { ...wallet.meta, hasPassphrase: true }, address };
    return hidden;
  }
  const keystore = wallet as WalletKeystore;
  const hidden: WalletKeystore = { ...keystore, id, meta: secretPhraseMeta({ path, hasPassphrase: true }), address };
  return hidden;
}

/**
 * A passkey phrase wallet open for the session, on another account (0 is the
 * first). Prompts for the passkey, which may be on a phone. Nothing is saved,
 * and a hidden wallet keeps its passphrase.
 */
export async function passkeyWalletAccount(wallet: PasskeyWallet, index: number): Promise<PasskeyWallet> {
  const passphrase = sessionPassphrase(wallet.id);
  const secret = await revealPasskeyWalletSecret(wallet, { passphrase });
  if (secret.type !== "secret-phrase") throw new Error("A private key has exactly one account.");
  const path = accountPath(index);
  const address = secretToAccount(secret, path, passphrase).address;
  return { ...wallet, meta: { ...wallet.meta, path }, address };
}

// ── More accounts ────────────────────────────────────────────────────────────
//
// A secret phrase has many accounts: by default one per path m/44'/60'/0'/0/n,
// and on Ledger's paths or any path the user types (see wallet-meta.ts). Each
// account is its own record, with the same secret (the same keystore, or the
// same passkey) and name, and the account's path and address.

/** How far apart accounts are searched for a free one. */
const MAX_ACCOUNTS = 100;

/**
 * Whether more accounts can be saved from this wallet: a saved secret phrase,
 * in a keystore or a passkey. A hidden or Shamir wallet's accounts aren't saved.
 */
export function canAddAccounts(wallet: Wallet): boolean {
  return canOpenHiddenWallet(wallet);
}

/**
 * Whether two records hold the same secret: the same passkey, or the same
 * encrypted keystore (as accounts added with addWalletAccount() do).
 */
export function sharesSecret(a: Wallet, b: Wallet): boolean {
  if (isPasskeyWallet(a) || isPasskeyWallet(b)) {
    return isPasskeyWallet(a) && isPasskeyWallet(b) && a.meta.credentialId === b.meta.credentialId;
  }
  // Records of a type this app doesn't know, and Shamir wallets, have no keystore.
  const ciphertext = (wallet: Wallet) => (wallet as Partial<WalletKeystore>).crypto?.ciphertext;
  return ciphertext(a) !== undefined && ciphertext(a) === ciphertext(b);
}

/**
 * The phrase's first account on a path template (the standard one by default)
 * whose address isn't in `taken`: the lowest index, so the same accounts come
 * back in the same order on any device. A template without {n} is one account.
 */
export function nextAccountPath(
  phrase: string,
  passphrase: string,
  taken: Iterable<string>,
  template: string = DERIVATION_SCHEMES.standard.template,
) {
  const used = new Set([...taken].map((address) => address.toLowerCase()));
  // The seed takes 2048 rounds of PBKDF2, so make it once.
  const root = HDKey.fromMasterSeed(mnemonicToSeedSync(phrase, passphrase));
  const last = template.includes("{n}") ? MAX_ACCOUNTS : 1;
  for (let index = 0; index < last; index++) {
    const path = templatePath(template, index);
    const account = hdKeyToAccount(root, { path: path as `m/44'/60'/${string}` });
    if (!used.has(account.address.toLowerCase())) return { index, path, address: account.address };
  }
  throw new Error(last === 1 ? "That account is already saved." : `This wallet already has ${MAX_ACCOUNTS} accounts on ${template}.`);
}

/**
 * A phrase's accounts `start` to `start + count - 1` on a path template, for
 * browsing them. The seed is made once.
 */
export function phraseAccounts(phrase: string, passphrase: string, template: string, start: number, count: number) {
  const root = HDKey.fromMasterSeed(mnemonicToSeedSync(phrase, passphrase));
  const indexes = template.includes("{n}") ? Array.from({ length: count }, (_, i) => start + i) : [0];
  return indexes.map((index) => {
    const path = templatePath(template, index);
    return { index, path, address: hdKeyToAccount(root, { path: path as `m/44'/60'/${string}` }).address };
  });
}

/**
 * A new record for a saved phrase wallet's account on `path`: the same secret
 * (keystore or passkey), name and passphrase flag, a new id, and `address`,
 * which the caller derived from the wallet's phrase on that path.
 */
export function accountRecord(wallet: Wallet, path: string, address: string): Wallet {
  if (!canAddAccounts(wallet)) throw new Error("Only a saved secret phrase has more accounts to save.");
  if (!isDerivationPath(path)) throw new Error(`${path} isn't a derivation path.`);
  if (isPasskeyWallet(wallet)) {
    const added: PasskeyWallet = { ...wallet, id: crypto.randomUUID(), meta: { ...wallet.meta, path }, address };
    return added;
  }
  const keystore = wallet as WalletKeystore;
  // The same keystore, so the same password opens every account. Legacy metadata becomes current.
  const meta =
    walletRecordStatus(wallet) === "outdated" ? secretPhraseMeta({ path }) : { ...keystore.meta, path };
  const added: WalletKeystore = { ...keystore, id: crypto.randomUUID(), meta, address };
  return added;
}

/**
 * Adds the next account of a saved secret-phrase wallet as a new record, with
 * the same secret and name: on the standard path, or on `template`. Opens the
 * wallet first: its password or its passkey. `taken` is every address already
 * on this device, so no account is added twice.
 */
export async function addWalletAccount(
  wallet: Wallet,
  taken: Iterable<string>,
  password: string,
  template: string = DERIVATION_SCHEMES.standard.template,
): Promise<Wallet> {
  if (!canAddAccounts(wallet)) throw new Error("Only a saved secret phrase has more accounts to save.");
  const secret = isPasskeyWallet(wallet)
    ? await revealPasskeyWalletSecret(wallet)
    : openKeystoreWallet(wallet as WalletKeystore, password).secret;
  if (secret.type !== "secret-phrase") throw new Error("Only a secret phrase has more accounts.");
  const { path, address } = nextAccountPath(secret.phrase, "", taken, template);
  return accountRecord(wallet, path, address);
}
