import { type Address, formatUnits, getAddress, isAddressEqual, type TransactionSerializableEIP1559 } from 'viem'
import { walletLabel } from '@/lib/wallet-meta'
import type { Wallet } from '@/types/wallet'
import { describeTransaction } from './agent/describe'
import { withClearSigning } from './clear-signing'
import { type ChainName, chains } from './chains'
import { WalletError } from './errors'
import { estimate, type Network, rpc, type Speed } from './network'
import { type Fees, findPending, type PendingTarget, refuseLeftSignature, replacementFees, replacementLines } from './pending'
import { report } from './progress'
import type { PreparedSend } from './send'
import { loadWallets } from './wallets'

// Speeding up and cancelling a pending transaction: a new one with its nonce
// and a higher fee, which nodes take in its place. A speed-up is the same
// transaction again; a cancel sends 0 to the sender itself, so nothing
// happens but the fee. Sending something else in its place is a send with
// `replace` (send.ts). Whichever is mined first wins: the others can't be,
// once the nonce is used.

export type ReplaceInput = {
  /** The pending transaction's hash. */
  hash: string
  /** Where to look it up when it wasn't sent from here (default: where it was sent, else the default chain). */
  chain?: ChainName | undefined
  rpcUrl?: string | undefined
  /** The network's going rate, scaled (default: fast). Always at least 10% more than the pending one pays. */
  speed?: Speed | undefined
  /** Exact fees per gas instead, which must be at least 10% more than now. */
  maxFeePerGas?: bigint | undefined
  maxPriorityFeePerGas?: bigint | undefined
  /** The wallet that sent it, when it isn't saved: a hidden or Shamir wallet open in the app. */
  wallet?: Wallet | undefined
}

/** Prepares the same transaction again, with its nonce and a higher fee. */
export async function prepareSpeedUp(input: ReplaceInput): Promise<PreparedSend> {
  const target = await findPending(input.hash, input)
  const wallet = await senderWallet(target.sender, input.wallet)
  const fees = await replacementFees(target.network, target.fees, { speed: input.speed, given: givenFees(input) })
  const { current } = target
  const transaction = {
    chainId: target.network.chainId,
    type: current.authorizationList ? 'eip7702' : 'eip1559',
    ...(current.to ? { to: current.to } : {}),
    value: current.value,
    data: current.data,
    // What it was estimated at: the same call needs the same gas.
    gas: current.gas,
    nonce: target.nonce,
    ...fees,
    ...(current.accessList ? { accessList: current.accessList } : {}),
    ...(current.authorizationList ? { authorizationList: current.authorizationList } : {}),
  } as PreparedSend['transaction']
  await checkFunds(target.network, wallet, transaction)
  const entry = target.pending?.latest
  const record = entry?.record ?? null
  const hint = record?.type === 'erc20' ? { symbol: record.tokenSymbol, decimals: record.tokenDecimals } : undefined
  const described = await withClearSigning((clear) => describeTransaction(transaction, hint, clear))
  return {
    wallet,
    chain: target.network.chain,
    recipient: { address: current.to ?? target.sender, ensName: record?.ensName ?? null, walletLabel: null },
    asset: { kind: 'native' },
    value: current.value,
    transaction,
    description: [
      `Speeds up ${target.currentHash}: the same transaction again, with its nonce (${target.nonce}) and a higher fee`,
      ...replacementLines(target, fees).slice(1),
      ...described,
    ],
    network: target.network,
    replaces: { hash: target.currentHash, kind: 'speed-up', text: entry?.text ?? null },
    owner: target.pending?.wallet ?? target.sender,
    record,
    text: entry?.text ?? `the transaction ${target.currentHash}`,
  }
}

/** Prepares a cancel: 0 from the sender to itself, with the pending transaction's nonce and a higher fee. */
export async function prepareCancel(input: ReplaceInput): Promise<PreparedSend> {
  const target = await findPending(input.hash, input)
  refuseLeftSignature(target, null, 'cancel')
  const wallet = await senderWallet(target.sender, input.wallet)
  const fees = await replacementFees(target.network, target.fees, { speed: input.speed, given: givenFees(input) })
  const { client } = target.network
  report('Estimating gas…')
  // 21,000 on Ethereum; more where the gas counts the L1 data fee too.
  const gas = await estimate(() => client.estimateGas({ account: target.sender, to: target.sender, value: 0n }))
  const transaction: TransactionSerializableEIP1559 & { chainId: number; nonce: number; gas: bigint } = {
    chainId: target.network.chainId,
    type: 'eip1559',
    to: target.sender,
    value: 0n,
    gas,
    nonce: target.nonce,
    ...fees,
  }
  await checkFunds(target.network, wallet, transaction)
  const symbol = chains[target.network.chain].nativeCurrency.symbol
  const text = target.pending?.latest.text
  return {
    wallet,
    chain: target.network.chain,
    recipient: { address: target.sender, ensName: null, walletLabel: walletLabel(wallet) },
    asset: { kind: 'native' },
    value: 0n,
    transaction,
    description: [
      `Cancels ${target.currentHash}${text ? `, ${text}` : ''}: sends 0 ${symbol} from ${walletLabel(wallet)} to itself in its place, with its nonce (${target.nonce}) and a higher fee`,
      ...replacementLines(target, fees).slice(1),
      ...describeTransaction(transaction),
    ],
    network: target.network,
    replaces: { hash: target.currentHash, kind: 'cancel', text: text ?? null },
    owner: target.pending?.wallet ?? target.sender,
    record: null,
    text: `0 ${symbol} from ${walletLabel(wallet)} to itself`,
  }
}

function givenFees(input: ReplaceInput): Partial<Fees> {
  return {
    ...(input.maxFeePerGas !== undefined ? { maxFeePerGas: input.maxFeePerGas } : {}),
    ...(input.maxPriorityFeePerGas !== undefined ? { maxPriorityFeePerGas: input.maxPriorityFeePerGas } : {}),
  }
}

/** The wallet that signs a replacement: the sender's. Only its key can. */
async function senderWallet(sender: Address, given: Wallet | undefined): Promise<Wallet> {
  if (given && isAddressEqual(given.address as Address, sender)) return given
  const saved = (await loadWallets()).find((w) => isAddressEqual(w.address as Address, sender))
  if (saved) return saved
  throw new WalletError('WALLET_NOT_FOUND', `${sender} sent it, and isn't a wallet here: only its own key can replace it`)
}

/** The sender must cover what it sends and the most the fee can be: the pending one isn't mined, so the balance still has it. */
async function checkFunds(network: Network, wallet: Wallet, transaction: { value?: bigint | undefined; gas: bigint; maxFeePerGas?: bigint | undefined }) {
  report('Reading the balance for the fee…')
  const balance = await rpc(() => network.client.getBalance({ address: getAddress(wallet.address) }))
  const needed = (transaction.value ?? 0n) + transaction.gas * (transaction.maxFeePerGas ?? 0n)
  if (needed > balance) {
    const symbol = chains[network.chain].nativeCurrency.symbol
    throw new WalletError('INSUFFICIENT_FUNDS', `${walletLabel(wallet)} needs up to ${formatUnits(needed, 18)} ${symbol} for this, and has ${formatUnits(balance, 18)}`, {
      hint: 'A lower fee needs less: a slower speed, or --max-fee. It must still be 10% more than the pending one pays.',
    })
  }
}

export type { PendingTarget }
