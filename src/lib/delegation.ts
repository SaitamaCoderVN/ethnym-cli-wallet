import { type Address, formatUnits, getAddress, type Hex, isAddressEqual, keccak256, type TransactionSerializableEIP1559, zeroAddress } from 'viem'
import { isPasskeyWallet, walletLabel } from '@/lib/wallet-meta'
import type { Wallet } from '@/types/wallet'
import { describeAuthorization, describeTransaction } from './agent/describe'
import { type ChainName, chains } from './chains'
import { type Delegate, DELEGATES, delegateName, delegateText, type DelegationState, parseDelegation, PLACEHOLDER_SIGNATURE } from './delegates'
import { gasStationText, requireGasStation } from './gas-station'
import { WalletError } from './errors'
import { addLog } from './logs'
import { settleMined, trackPending } from './pending'
import { releaseNonce, sentNonce, takeNextNonce } from './nonces'
import { connect, type Network, rpc } from './network'
import { report } from './progress'
import { broadcastRaw, estimate, explorerUrl, isSessionWallet, SPEED_PERCENT, type Speed, waitForReceipt } from './send'
import { type SignerOptions, walletSigner } from './signer'

// EIP-7702 delegation: an account (an address with a key) runs a contract's
// code when called, on one chain, keeping its address, its funds and its key.
// ethnym delegates to the contracts in delegates.ts only. The account sends
// the change itself: a transaction to itself carrying an authorization it
// signed for that chain and its next nonce (delegates.ts has the rules).

export { type DelegationState, parseDelegation } from './delegates'

/** A delegate by id, name or address, any case: "calibur", "Simple7702Account", "ambire", "0x…". */
export function findDelegate(query: string): Delegate {
  const q = query.trim().toLowerCase()
  const found = DELEGATES.find(
    (d) => d.id === q || d.name.toLowerCase() === q || d.name.toLowerCase().replace(/account(7702)?$/, '') === q || d.address.toLowerCase() === q,
  )
  if (!found) {
    throw new WalletError('INVALID_INPUT', `ethnym doesn't delegate to "${query}"`, {
      hint: `Pick one of: ${DELEGATES.map((d) => d.id).join(', ')}. \`ethnym delegation contracts\` describes them.`,
    })
  }
  return found
}

/** What `address` delegates to on `chain`. Online only. */
export async function delegationState(address: Address, chain: ChainName, rpcUrl?: string): Promise<DelegationState> {
  const network = await connect(chain, rpcUrl)
  report(`Reading ${address}'s code on ${chains[chain].name}…`)
  return parseDelegation(await rpc(() => network.client.getCode({ address })))
}

/** A delegation state in words: "Delegates to Calibur by Uniswap Labs, 0x…", "No delegation: a plain account". */
export function stateText(state: DelegationState): string {
  if (state.kind === 'none') return 'No delegation: a plain account'
  if (state.kind === 'contract') return 'A contract, not an account with a key'
  return `Delegates to ${delegateText(state.contract)}${state.delegate ? '' : ". It isn't one of ethnym's contracts: another wallet or app set it"}`
}

export type PreparedDelegation = {
  wallet: Wallet
  chain: ChainName
  network: Network
  /** The contract to delegate to, or null to remove the delegation. */
  delegate: Delegate | null
  /** What the account delegates to now. */
  current: DelegationState
  /**
   * The transaction to the account that carries the authorization: the
   * account's own, or the gas station's. Signing adds the authorization and
   * makes it an EIP-7702 transaction.
   */
  transaction: TransactionSerializableEIP1559 & { chainId: number; nonce: number; gas: bigint }
  /** The gas station, when it sends it and pays the fee. */
  gasStation: Wallet | null
  /** The authorization's nonce: the account's next one when it sends the transaction itself (that comes first), its current one when the gas station does. */
  authorizationNonce: number
  /** What it does, in words, for the review. */
  description: string[]
}

/**
 * Gas for the contract's code, which runs when the transaction reaches the
 * account: the estimate can't see it, since a placeholder authorization
 * doesn't take effect.
 */
const RUN_HEADROOM = 10_000n

/**
 * More gas for storing a delegation on an account with no code, which the
 * estimate can miss: on Sepolia, under its newer gas rules, it estimated
 * 19,816 for a first delegation that used 58,052, and the transaction ran out
 * of gas. Mainnet's estimate counts it. Unused gas isn't paid.
 */
const FIRST_DELEGATION_GAS = 50_000n

/**
 * Builds and checks a change to an account's delegation, without signing it:
 * to `delegate`, or (null) back to a plain account. The account sends it and
 * pays, or, with `gasStation`, the gas station does: then the account needs no
 * ETH at all. Online only.
 */
export async function prepareDelegation({
  wallet,
  chain,
  rpcUrl,
  delegate,
  speed = 'normal',
  gasStation = false,
}: {
  wallet: Wallet
  chain: ChainName
  rpcUrl?: string | undefined
  delegate: Delegate | null
  speed?: Speed | undefined
  gasStation?: boolean | undefined
}): Promise<PreparedDelegation> {
  if (isPasskeyWallet(wallet)) throw new WalletError('PASSKEY_UNSUPPORTED', `${walletLabel(wallet)} is a passkey wallet, which only the web wallet can unlock`)
  const station = gasStation ? await requireGasStation(wallet) : null
  const network = await connect(chain, rpcUrl)
  const { client } = network
  const address = getAddress(wallet.address)
  const payer = station ? getAddress(station.address) : address
  const where = chains[chain].name
  report(station ? `Reading ${walletLabel(wallet)}'s delegation and nonce, and the gas station's balance, on ${where}…` : `Reading ${walletLabel(wallet)}'s delegation, nonce and balance on ${where}…`)
  const [code, nonce, payerNonce, fees, balance] = await rpc(() =>
    Promise.all([
      client.getCode({ address }),
      client.getTransactionCount({ address, blockTag: 'pending' }),
      station ? client.getTransactionCount({ address: payer, blockTag: 'pending' }) : Promise.resolve(0),
      client.estimateFeesPerGas(),
      client.getBalance({ address: payer }),
    ]),
  )
  const current = parseDelegation(code)
  if (current.kind === 'contract') throw new WalletError('INVALID_INPUT', `${address} is a contract on ${where}, not an account with a key`)
  if (delegate && current.kind === 'delegated' && isAddressEqual(current.contract, delegate.address)) {
    throw new WalletError('DUPLICATE', `${walletLabel(wallet)} already delegates to ${delegate.name} on ${where}`)
  }
  if (!delegate && current.kind === 'none') throw new WalletError('INVALID_INPUT', `${walletLabel(wallet)} has no delegation on ${where} to remove`)

  const contract = delegate?.address ?? zeroAddress
  const chainId = chains[chain].id
  const authorizationNonce = station ? nonce : nonce + 1
  const authorization = { address: contract, chainId, nonce: authorizationNonce, ...PLACEHOLDER_SIGNATURE }
  report('Estimating gas…')
  const estimated = await estimate(() => client.estimateGas({ account: payer, to: address, value: 0n, authorizationList: [authorization] }))
  const gas = estimated + RUN_HEADROOM + (delegate && current.kind === 'none' ? FIRST_DELEGATION_GAS : 0n)
  const maxFeePerGas = (fees.maxFeePerGas * SPEED_PERCENT[speed]) / 100n
  const maxPriorityFeePerGas = (fees.maxPriorityFeePerGas * SPEED_PERCENT[speed]) / 100n
  if (gas * maxFeePerGas > balance) {
    const symbol = chains[chain].nativeCurrency.symbol
    const who = station ? `The gas station, ${walletLabel(station)},` : walletLabel(wallet)
    throw new WalletError('INSUFFICIENT_FUNDS', `${who} needs up to ${formatUnits(gas * maxFeePerGas, 18)} ${symbol} on ${where} for the network fee, and has ${formatUnits(balance, 18)}`)
  }
  const transaction = { chainId, type: 'eip1559' as const, to: address, value: 0n, nonce: station ? payerNonce : nonce, gas, maxFeePerGas, maxPriorityFeePerGas }
  const lines = describeTransaction({ ...transaction, type: 'eip7702', authorizationList: [authorization] })
  // The review knows which account the authorization delegates, before it's signed: name it.
  lines.splice(lines.findIndex((l) => l.startsWith('Delegation (EIP-7702)')), 1, ...describeAuthorization(chainId, authorization, address).slice(0, 1))
  // The gas station signs the transaction; the account signs only the authorization.
  if (station) lines.push(`Sent and paid for by ${gasStationText(station)}`)
  return { wallet, chain, network, delegate, current, transaction, gasStation: station, authorizationNonce, description: describeDelegation(lines, delegate, current) }
}

/** The review: the transaction as the agent describes it, then what changes. */
function describeDelegation(lines: string[], delegate: Delegate | null, current: DelegationState): string[] {
  if (current.kind === 'delegated') {
    lines.push(`Replaces: ${delegateText(current.contract)}`, "What it kept in the account's storage stays there: EIP-7702 doesn't clear it.")
  }
  if (!delegate) return [...lines, 'Afterwards the account is a plain account again, with no code.']
  return [...lines, `${delegateName(delegate)}: ${delegate.summary}`, ...delegate.details.map((d) => `  ${d}`)]
}

export type DelegationResult = {
  hash: Hex
  /** "success" or "reverted" once mined; null when not waited for, or replaced. */
  status: 'success' | 'reverted' | null
  /** Another transaction with its nonce, mined instead (sped up or cancelled meanwhile). Null otherwise. */
  replacedBy: Hex | null
  explorerUrl: string | null
  signedWith: 'agent' | 'password'
}

/** Signs a prepared delegation change, sends it, and (with `wait`) waits for it to be mined. */
export async function executeDelegation(
  prepared: PreparedDelegation,
  signerOptions: SignerOptions = {},
  { wait = true, gasStationPassword }: { wait?: boolean; /** The gas station's password, from the UI's own field. */ gasStationPassword?: string | undefined } = {},
): Promise<DelegationResult> {
  const { wallet, delegate, network, chain, gasStation } = prepared
  const contract = delegate?.address ?? zeroAddress
  const signer = await walletSigner(wallet, signerOptions)
  if (signer.address.toLowerCase() !== wallet.address.toLowerCase()) throw new WalletError('INVALID_SECRET', "The unlocked key isn't this wallet's")
  const sender = getAddress((gasStation ?? wallet).address)
  // Take the sender's next nonce now, so another send from this device can't
  // (nonces.ts). Paying itself, the account's authorization takes the one after.
  const transaction = await takeNextNonce(network, sender, prepared.transaction)
  const giveBack = (error: unknown): never => {
    releaseNonce(transaction.chainId, sender, transaction.nonce)
    throw error
  }
  if (signer.via === 'password') report('Signing…')
  let signed: Hex
  try {
    if (gasStation) {
      const authorization = await signer.signAuthorizationFor({ contract, chainId: transaction.chainId, nonce: prepared.authorizationNonce })
      const stationSigner = await walletSigner(gasStation, { password: gasStationPassword })
      if (stationSigner.via === 'password') report('Signing the gas station’s transaction…')
      signed = await stationSigner.signTransaction({ ...transaction, type: 'eip7702', authorizationList: [authorization] })
    } else {
      signed = await signer.signDelegation(transaction, contract)
    }
  } catch (error) {
    return giveBack(error)
  }
  const hash = keccak256(signed)
  const what = delegate ? `Delegated ${walletLabel(wallet)} to ${delegateText(delegate.address)}` : `Removed ${walletLabel(wallet)}'s delegation`
  await broadcastRaw(network, signed, { nextNonce: true }).catch(giveBack)
  sentNonce(transaction.chainId, sender, transaction.nonce)
  // Kept as pending until it's mined, so it can be sped up (pending.ts). It isn't a send: no history record.
  if (!isSessionWallet(wallet)) {
    trackPending({ chainId: transaction.chainId, hash, sender, nonce: transaction.nonce, wallet: getAddress(wallet.address), text: `${what} on ${chains[chain].name}`, record: null, raw: signed })
  }
  const receipt = wait ? await waitForReceipt(network, hash, { from: sender, nonce: transaction.nonce, to: transaction.to ?? null, value: transaction.value ?? 0n, input: transaction.data ?? '0x' }) : null
  const replacedBy = receipt && receipt.transactionHash.toLowerCase() !== hash ? receipt.transactionHash : null
  if (receipt) settleMined(transaction.chainId, sender, transaction.nonce, receipt)
  const was = prepared.current.kind === 'delegated' ? ` (it delegated to ${delegateText(prepared.current.contract)})` : ''
  const outcome = replacedBy ? ` (${replacedBy} took its place and was mined)` : receipt?.status === 'reverted' ? ' (it reverted)' : receipt ? '' : ' (not waited for)'
  const paid = gasStation ? `, paid by ${gasStationText(gasStation)}` : ''
  await addLog({
    action: delegate ? 'delegation.set' : 'delegation.remove',
    text: `${what}${was} on ${chains[chain].name}${paid}${outcome}`,
    wallets: gasStation ? [wallet, gasStation] : [wallet],
    chain,
    txHash: hash,
  })
  const url = explorerUrl(transaction.chainId, hash)
  if (receipt?.status === 'reverted' && !replacedBy) {
    // The authorization takes effect even when the call to the account reverts.
    throw new WalletError('TX_REVERTED', `The transaction was mined but reverted: ${hash}`, {
      hint: `The delegation may have changed anyway: check with \`ethnym delegation show --chain ${chain}\`.${url ? ` ${url}` : ''}`,
    })
  }
  return { hash, status: receipt && !replacedBy ? receipt.status : null, replacedBy, explorerUrl: url, signedWith: signer.via }
}
