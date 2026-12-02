import type { PasskeyWallet, WalletSecret } from '@/types/wallet'
import { WalletError } from './errors'

// The web wallet's passkey-wallet.ts runs WebAuthn for the ethnym.com relying
// party, which a terminal can't do. This stands in for it so ethnym-wallet.ts
// stays identical to the other apps' copy: passkey records are listed and their
// addresses used, but unlocking one fails with a coded error.

export type PasskeyUnlockOptions = { passphrase?: string | undefined }

function unsupported(wallet: PasskeyWallet): never {
  throw new WalletError('PASSKEY_UNSUPPORTED', `${wallet.name} is a passkey wallet, which only the web wallet can unlock`, {
    hint: 'Open it in the ETHnym web wallet, or use a password wallet here. Its address and balances still work.',
  })
}

export async function unlockPasskeyWallet(wallet: PasskeyWallet, _options: PasskeyUnlockOptions = {}): Promise<never> {
  return unsupported(wallet)
}

export async function revealPasskeyWalletSecret(
  wallet: PasskeyWallet,
  _options: PasskeyUnlockOptions = {},
): Promise<WalletSecret> {
  return unsupported(wallet)
}
