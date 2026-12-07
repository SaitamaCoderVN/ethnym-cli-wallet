import { getAddress, isAddressEqual } from 'viem'
import { isPasskeyWallet, walletLabel } from '@/lib/wallet-meta'
import { type Delegate, DELEGATES, DELEGATION_ABOUT, delegateName } from '../lib/delegates'
import { delegationState, executeDelegation, type PreparedDelegation, prepareDelegation, stateText } from '../lib/delegation'
import { WalletError } from '../lib/errors'
import { loadGasStation } from '../lib/gas-station'
import type { MenuState } from './index'
import { delegationText } from '../lib/explain'
import { choose, p, run, showOutcome, signWithPasswords, yes } from './kit'

/** The selected wallet's delegation on the current chain (EIP-7702): what it is, and changing or removing it. */
export async function delegationMenu(state: MenuState): Promise<void> {
  const wallet = state.active
  if (!wallet) throw new WalletError('NO_WALLET_SELECTED', 'Select a wallet first, under Wallets')
  if (isPasskeyWallet(wallet)) throw new WalletError('PASSKEY_UNSUPPORTED', `${walletLabel(wallet)} is a passkey wallet: only the web wallet can sign with it`)
  if (state.offline) throw new WalletError('OFFLINE', 'Delegations are read and changed online only', { hint: 'Turn offline mode off under Settings.' })

  const current = await run(`Reading ${walletLabel(wallet)}'s delegation on ${state.chain}…`, () => delegationState(getAddress(wallet.address), state.chain), stateText)
  p.log.message(DELEGATION_ABOUT)
  const isCurrent = (d: Delegate) => current.kind === 'delegated' && isAddressEqual(current.contract, d.address)
  const choice = await choose<Delegate | 'remove'>(`${walletLabel(wallet)} on ${state.chain}: delegate to`, [
    ...DELEGATES.map((d) => ({ value: d, label: `${delegateName(d)}${isCurrent(d) ? ' (current)' : ''}`, hint: d.summary })),
    ...(current.kind === 'delegated' ? [{ value: 'remove' as const, label: 'Remove the delegation', hint: 'back to a plain account' }] : []),
  ])
  if (choice !== 'remove') p.note([choice.address, ...choice.details, choice.source].join('\n'), delegateName(choice))
  if (choice !== 'remove' && isCurrent(choice)) return p.log.info(`${walletLabel(wallet)} already delegates to ${choice.name} on ${state.chain}`)

  const delegate = choice === 'remove' ? null : choice
  const station = await loadGasStation()
  const gasStation =
    station !== null &&
    station.address.toLowerCase() !== wallet.address.toLowerCase() &&
    (await choose('Who pays the network fee?', [
      { value: false, label: walletLabel(wallet) },
      { value: true, label: `The gas station, ${walletLabel(station)}`, hint: `${walletLabel(wallet)} only signs, and needs no ETH` },
    ]))
  const prepared = await run(
    delegate ? `Checking the delegation to ${delegate.name}…` : 'Checking the removal…',
    () => prepareDelegation({ wallet, chain: state.chain, delegate, gasStation }),
    () => 'Ready to review',
  )
  await signAndSend(prepared)
}

async function signAndSend(prepared: PreparedDelegation): Promise<void> {
  const { wallet } = prepared
  p.note([`Account: ${walletLabel(wallet)}`, `         ${wallet.address}`, ...prepared.description].join('\n'), 'Review')
  if (!(await yes('Sign and send it?', false))) return
  const result = await signWithPasswords(wallet, prepared.gasStation, (password, gasStationPassword) =>
    run('Signing…', () => executeDelegation(prepared, { password }, { gasStationPassword }), (r) => (r.status === 'success' ? 'Confirmed' : 'Sent')),
  )
  showOutcome(delegationText(prepared, result), result)
}
