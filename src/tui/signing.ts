import { walletLabel } from '@/lib/wallet-meta'
import type { Wallet } from '@/types/wallet'
import { signsWithout } from '../lib/signer'
import type { Field, FormValues } from './components/Form'

// The review's form when one or two wallets sign: the wallet, and the gas
// station when it pays. Each one asks for its password unless it signs
// without (the agent, Touch ID, …); a cancelled Touch ID prompt asks after all.

/** Whose password the review asks for. */
export type Asks = { wallet: boolean; station: boolean }

export async function whoAsks(wallet: Wallet, station: Wallet | null): Promise<Asks> {
  return { wallet: (await signsWithout(wallet)) === null, station: station !== null && (await signsWithout(station)) === null }
}

/** After a Touch ID failure: also ask for the password of each wallet that signs with Touch ID. */
export async function askInsteadOfTouchId(asks: Asks, wallet: Wallet, station: Wallet | null): Promise<Asks> {
  return {
    wallet: asks.wallet || (await signsWithout(wallet)) === 'touchid',
    station: asks.station || (station !== null && (await signsWithout(station)) === 'touchid'),
  }
}

export function signFields(asks: Asks, wallet: Wallet, station: Wallet | null): Field[] {
  const fields: Field[] = []
  if (asks.wallet) fields.push({ key: 'password', label: `Password for ${walletLabel(wallet)}`, kind: 'secret' })
  if (asks.station && station) fields.push({ key: 'stationPassword', label: `Password for the gas station, ${walletLabel(station)}`, kind: 'secret' })
  return fields.length ? fields : [{ key: 'go', label: 'Sign and send?', kind: 'choice', options: [{ label: 'Yes', value: 'yes' }] }]
}

/** The typed passwords, for executeSend and executeDelegation. */
export function typedPasswords(asks: Asks, v: FormValues) {
  return { password: asks.wallet ? v.password : undefined, stationPassword: asks.station ? v.stationPassword : undefined }
}

export function signingMessage(asks: Asks): string {
  return asks.wallet || asks.station ? 'Decrypting the keystore…' : 'Signing…'
}
