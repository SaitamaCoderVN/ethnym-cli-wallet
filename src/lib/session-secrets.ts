import { HDKey, hdKeyToAccount } from "viem/accounts";
import type { ShamirWallet } from "@/types/wallet";

// Secrets of wallets open only for the session: a hidden wallet's passphrase,
// and a Shamir wallet's master secret. They live in this module's memory,
// never in storage, so nothing on the device shows these wallets exist. They
// go when the wallet is closed or the page is. See "Session wallets" in
// docs/wallet-format.md. Keep this file identical across the ETHnym apps.

const passphrases = new Map<string, string>();
const seeds = new Map<string, Uint8Array>();

/** Keeps a hidden wallet's passphrase for the session, by wallet id. */
export function rememberPassphrase(walletId: string, passphrase: string): void {
  passphrases.set(walletId, passphrase);
}

/** The passphrase of an open hidden wallet, if there is one. */
export function sessionPassphrase(walletId: string): string | undefined {
  return passphrases.get(walletId);
}

/** Keeps a Shamir wallet's master secret (its BIP-32 seed) for the session, by wallet id. */
export function rememberSeed(walletId: string, seed: Uint8Array): void {
  seeds.set(walletId, seed);
}

/** Drops a session wallet's secrets, overwriting the seed's bytes. */
export function forgetSessionSecrets(walletId: string): void {
  passphrases.delete(walletId);
  seeds.get(walletId)?.fill(0);
  seeds.delete(walletId);
}

/** The account of an open Shamir wallet on `path`. Throws once the wallet is closed. */
export function shamirAccount(wallet: ShamirWallet, path: string = wallet.meta.path) {
  const seed = seeds.get(wallet.id);
  if (!seed) throw new Error("This Shamir wallet was closed. Open it again with its shares.");
  return hdKeyToAccount(HDKey.fromMasterSeed(seed), { path: path as `m/44'/60'/${string}` });
}
