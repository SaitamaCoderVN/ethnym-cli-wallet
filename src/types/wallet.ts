import type { Keystore } from 'ox';
import type { Hex } from 'viem';

// Wallet record format: see docs/wallet-format.md. Keep this file identical
// across the ETHnym apps.

/** Metadata of a secret-phrase wallet at the current walletVersion. */
export type SecretPhraseMeta = {
  walletVersion: number;
  type: 'secret-phrase';
  /** BIP-32 derivation path of the wallet's address. */
  path: string;
  /**
   * Whether a BIP-39 passphrase (the 13th/25th word) is part of the seed. Always
   * false in saved records: a wallet with a passphrase is a hidden wallet, open
   * only for the session and never saved.
   */
  hasPassphrase: boolean;
  /** For people who open the file. Code never reads it. */
  note: string;
};

/** Metadata of a private-key wallet at the current walletVersion. */
export type PrivateKeyMeta = {
  walletVersion: number;
  type: 'private-key';
  /** For people who open the file. Code never reads it. */
  note: string;
};

/** What a passkey wallet's 32-byte secret becomes. */
export type PasskeyWalletKind = '12-words' | '24-words' | 'private-key';

/** Where a passkey wallet's secret comes from. */
export type PasskeySecretSource = 'prf' | 'user-id';

/** Metadata of a passkey wallet at the current walletVersion. */
export type PasskeyMeta = {
  walletVersion: number;
  type: 'passkey';
  kind: PasskeyWalletKind;
  /** The passkey's PRF output, or the random bytes stored in its user ID. */
  secretSource: PasskeySecretSource;
  /** The WebAuthn relying party the passkey belongs to. */
  rpId: string;
  /** The passkey's credential ID, hex. */
  credentialId: Hex;
  /** BIP-32 derivation path of the address. Only for the secret-phrase kinds. */
  path?: string;
  /** True only on a hidden wallet open for the session (the phrase with a passphrase). Never saved. */
  hasPassphrase?: boolean;
  /** For people who open the file. Code never reads it. */
  note: string;
};

/**
 * Metadata of a Shamir wallet: SLIP-39 shares, combined for the session. It's
 * never saved; the shares are the wallet.
 */
export type ShamirMeta = {
  walletVersion: number;
  type: 'shamir-shares';
  /** BIP-32 derivation path of the address, from the master secret as the seed. */
  path: string;
  /** Whether it was opened with a passphrase: a hidden wallet. */
  hasPassphrase: boolean;
  note: string;
};

/** Metadata of a keystore wallet at the current walletVersion. */
export type KeystoreMeta = SecretPhraseMeta | PrivateKeyMeta;

/** Metadata of a wallet record at the current walletVersion. */
export type WalletMeta = KeystoreMeta | PasskeyMeta | ShamirMeta;

/** The kinds of wallet this app knows. */
export type WalletType = WalletMeta['type'];

/** Metadata written before walletVersion existed (walletVersion 0). */
export type LegacyWalletMeta = {
  walletVersion?: undefined;
  type: string;
  note: string;
  umVersion?: string;
};

/** A wallet whose secret is encrypted with a password in a v3 keystore. */
export type WalletKeystore = Keystore.Keystore & {
  meta: KeystoreMeta | LegacyWalletMeta;
  name: string;
  address: string;
};

/** A wallet whose secret lives in a passkey. It has no keystore. */
export type PasskeyWallet = {
  /** Random UUID identifying the record, like a keystore's id. */
  id: string;
  meta: PasskeyMeta;
  name: string;
  address: string;
};

/**
 * A Shamir wallet open for the session. Its master secret stays in memory
 * (session-secrets.ts), never in the record, and the record is never saved.
 */
export type ShamirWallet = {
  id: string;
  meta: ShamirMeta;
  name: string;
  address: string;
};

/** Any wallet: stored, or open only for the session. */
export type Wallet = WalletKeystore | PasskeyWallet | ShamirWallet;

/** A decrypted wallet secret. */
export type WalletSecret =
  | { type: 'secret-phrase'; phrase: string }
  | { type: 'private-key'; privateKey: Hex };
