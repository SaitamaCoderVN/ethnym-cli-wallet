import { HDKey, hdKeyToAccount } from "viem/accounts";
import type { ShamirWallet } from "@/types/wallet";
import { DEFAULT_DERIVATION_PATH, WALLET_VERSION, accountPath } from "@/lib/wallet-meta";
import { combineShares, generateShares, type Slip39Scheme } from "@/lib/slip39";
import { rememberSeed, shamirAccount } from "@/lib/session-secrets";

// Shamir wallets: see "shamir-shares" in docs/wallet-format.md. Keep this file
// identical across the ETHnym apps.
//
// The shares are the wallet. Creating one makes a random master secret,
// splits it into SLIP-39 shares and forgets it; nothing is saved. To use the
// wallet, enough shares are combined for the session, and it's closed (its
// secret dropped) when done.

/** A Shamir wallet's strength: 128 bits makes 20-word shares, 256 bits 33-word shares. */
export type ShamirStrength = 128 | 256;

/** The address of a master secret's account on `path`: the master secret is the BIP-32 seed. */
function masterSecretAddress(masterSecret: Uint8Array, path = DEFAULT_DERIVATION_PATH): string {
  return hdKeyToAccount(HDKey.fromMasterSeed(masterSecret), { path: path as `m/44'/60'/${string}` }).address;
}

/** A new Shamir backup: every group's shares, and the wallet's first address. */
export type ShamirBackup = { groups: string[][]; address: string };

/**
 * Makes a new Shamir wallet: a random master secret split by the scheme. The
 * master secret is overwritten afterwards; only the shares are left. Shares are
 * made without a passphrase: any passphrase opens a hidden wallet later.
 */
export async function createShamirBackup(strength: ShamirStrength, scheme: Slip39Scheme): Promise<ShamirBackup> {
  const masterSecret = crypto.getRandomValues(new Uint8Array(strength / 8));
  try {
    const groups = await generateShares(masterSecret, scheme);
    return { groups, address: masterSecretAddress(masterSecret) };
  } finally {
    masterSecret.fill(0);
  }
}

function shamirRecord(id: string, name: string, path: string, hasPassphrase: boolean, address: string): ShamirWallet {
  return {
    id,
    meta: {
      walletVersion: WALLET_VERSION,
      type: "shamir-shares",
      path,
      hasPassphrase,
      note: "ETHnym Shamir wallet (SLIP-39), open for this session only. It's never saved: its shares are the wallet.",
    },
    name,
    address,
  };
}

/**
 * Opens a Shamir wallet for the session from exactly enough shares (see
 * shareProgress().selection) and an optional passphrase. Every passphrase opens
 * a wallet: none gives the standard one, any other a hidden one. The master
 * secret is kept in memory (session-secrets.ts) until the wallet is closed.
 */
export async function openShamirWallet(shares: string[], passphrase: string, name: string): Promise<ShamirWallet> {
  const masterSecret = await combineShares(shares, passphrase);
  const id = crypto.randomUUID();
  rememberSeed(id, masterSecret);
  return shamirRecord(id, name, DEFAULT_DERIVATION_PATH, passphrase !== "", masterSecretAddress(masterSecret));
}

/** The same open Shamir wallet on another account (0 is the first). Throws once it's closed. */
export function shamirWalletAccount(wallet: ShamirWallet, index: number): ShamirWallet {
  const path = accountPath(index);
  return shamirRecord(wallet.id, wallet.name, path, wallet.meta.hasPassphrase, shamirAccount(wallet, path).address);
}
