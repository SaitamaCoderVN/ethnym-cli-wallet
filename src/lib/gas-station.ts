import { type Address, formatUnits, getAddress, type Hex, isAddressEqual, type TransactionSerializableEIP1559 } from 'viem'
import { isPasskeyWallet, walletLabel } from '@/lib/wallet-meta'
import type { Wallet } from '@/types/wallet'
import { ambireReadAbi, type Batch, type BatchCall, batchDelegate, batchKind, caliburReadAbi, caliburSalt, executeData, ownerExecuteData, PLACEHOLDER_BATCH_SIGNATURE } from './batch'
import { type ChainName, chains } from './chains'
import { delegateText, parseDelegation } from './delegates'
import { WalletError } from './errors'
import { estimate, type Network, rpc, SPEED_PERCENT, type Speed } from './network'
import { atLeast, type Fees, minimumReplacementFees } from './pending'
import { report } from './progress'
import { loadSettings, setGasStationAddress } from './settings-store'
import type { WalletSigner } from './signer'
import { loadWallets } from './wallets'

// The gas station: one saved wallet, set in settings, that pays the gas for
// the others. A wallet delegated to Calibur or Ambire (EIP-7702) signs a
// batch of calls; the gas station sends it to the wallet's own address, in a
// transaction it signs and pays for, and the wallet's code checks the
// signature and makes the calls. The wallet needs no ETH for gas.

/** How long a Calibur batch can be sent for: Calibur refuses it after that. Ambire's don't expire. */
export const BATCH_LIFETIME_SECONDS = 30 * 60

/**
 * Gas for checking the signature and using the batch nonce, on top of the
 * account running the calls itself: 21,000 to 39,000 on Calibur and Ambire
 * (most of it storing the first nonce), measured on-chain. Unused gas isn't paid.
 */
const SIGNATURE_GAS = 60_000n

/**
 * More gas for an account's first batch through its delegation (batch nonce
 * 0), which stores the nonce for the first time: on Sepolia, under its newer
 * gas rules, a first batch used 163,721 where the account running the calls
 * itself estimated 36,741, with Calibur and Ambire alike; the next fit in
 * SIGNATURE_GAS. Unused gas isn't paid.
 */
const FIRST_BATCH_GAS = 100_000n

/** The gas station's address as set, whether or not that wallet is still saved here. */
export async function gasStationAddress(): Promise<Address | null> {
  const { gasStation } = await loadSettings()
  return gasStation ? getAddress(gasStation) : null
}

/** The gas station wallet: set, and saved here. */
export async function loadGasStation(): Promise<Wallet | null> {
  const address = await gasStationAddress()
  if (!address) return null
  return (await loadWallets()).find((w) => isAddressEqual(w.address as Address, address)) ?? null
}

/** Sets the gas station: a saved wallet that can sign here (not a passkey wallet), or null for none. */
export async function setGasStation(wallet: Wallet | null): Promise<void> {
  if (wallet && isPasskeyWallet(wallet)) throw new WalletError('PASSKEY_UNSUPPORTED', `${walletLabel(wallet)} is a passkey wallet, which only the web wallet can sign with`)
  const address = wallet ? getAddress(wallet.address) : null
  await setGasStationAddress(address, wallet ? `Set the gas station to ${walletLabel(wallet)}: ${address}` : 'Turned the gas station off')
}

/** The gas station, to pay for `wallet`: set, saved here, and another wallet. */
export async function requireGasStation(wallet: Wallet): Promise<Wallet> {
  const station = await loadGasStation()
  if (!station) {
    const address = await gasStationAddress()
    throw new WalletError('NO_GAS_STATION', address ? `The gas station, ${address}, isn't saved here any more` : 'No gas station is set', {
      hint: 'Pick the wallet that pays with `ethnym settings gas-station <wallet>`.',
    })
  }
  if (isAddressEqual(station.address as Address, wallet.address as Address)) {
    throw new WalletError('INVALID_INPUT', `${walletLabel(wallet)} is the gas station`, { hint: 'Leave out --gas-station: it pays its own gas.' })
  }
  return station
}

/** A send the gas station pays for: the batch the wallet signs, and who sends it. */
export type Sponsorship = { gasStation: Wallet; batch: Batch }

export type SponsoredTransaction = TransactionSerializableEIP1559 & { chainId: number; nonce: number; gas: bigint; to: Address; data: Hex }

/**
 * Builds the gas station's transaction running `calls` from `wallet`, with a
 * placeholder signature for the review (signSponsored puts in the real one),
 * after checking that the wallet's delegation runs batches and that the gas
 * station can pay. The wallet's own balance for the calls is the caller's to check.
 */
export async function prepareSponsored({
  network,
  wallet,
  chain,
  calls,
  speed = 'normal',
  replacing,
}: {
  network: Network
  wallet: Wallet
  chain: ChainName
  calls: BatchCall[]
  speed?: Speed | undefined
  /** In place of the gas station's pending transaction: its nonce, and the fees it pays, to outbid. */
  replacing?: { nonce: number; fees: Fees } | undefined
}): Promise<{ sponsorship: Sponsorship; transaction: SponsoredTransaction }> {
  const gasStation = await requireGasStation(wallet)
  const { client } = network
  const account = getAddress(wallet.address)
  const station = getAddress(gasStation.address)
  const where = chains[chain].name
  report(`Reading ${walletLabel(wallet)}'s delegation on ${where}…`)
  const state = parseDelegation(await rpc(() => client.getCode({ address: account })))
  const delegate = state.kind === 'delegated' ? batchDelegate(state.contract) : undefined
  if (!delegate) {
    throw new WalletError(
      'DELEGATION_REQUIRED',
      state.kind === 'delegated'
        ? `${walletLabel(wallet)} delegates to ${delegateText(state.contract)} on ${where}, which can't run a batch the gas station sends`
        : `${walletLabel(wallet)} isn't delegated on ${where}, so the gas station can't send for it`,
      { hint: `Delegate it to Calibur or Ambire first: \`ethnym delegation set calibur --chain ${chain} --gas-station\` (the gas station pays for that too).` },
    )
  }
  const kind = batchKind(delegate.address)
  report(`Reading ${walletLabel(wallet)}'s batch nonce, and the gas station's nonce, fees and balance…`)
  const [batchNonce, salt, fees, pendingNonce, balance] = await rpc(() =>
    Promise.all([
      kind === 'calibur'
        ? client.readContract({ address: account, abi: caliburReadAbi, functionName: 'getSeq', args: [0n] })
        : client.readContract({ address: account, abi: ambireReadAbi, functionName: 'nonce' }),
      kind === 'calibur' ? client.readContract({ address: account, abi: caliburReadAbi, functionName: 'eip712Domain' }).then((d) => d[5]) : Promise.resolve(null),
      client.estimateFeesPerGas(),
      client.getTransactionCount({ address: station, blockTag: 'pending' }),
      client.getBalance({ address: station }),
    ]),
  )
  if (salt !== null && salt.toLowerCase() !== caliburSalt(delegate.address).toLowerCase()) {
    throw new WalletError('UNSAFE_TRANSACTION', `${walletLabel(wallet)}'s Calibur signing domain was changed (its salt), which ethnym doesn't sign for`)
  }
  const batch: Batch = {
    account,
    delegate: delegate.address,
    chainId: chains[chain].id,
    calls,
    nonce: batchNonce,
    executor: kind === 'calibur' ? station : null,
    deadline: kind === 'calibur' ? BigInt(Math.floor(Date.now() / 1000) + BATCH_LIFETIME_SECONDS) : null,
  }
  report('Estimating gas…')
  // The account running the calls itself: what the batch costs, less the signature check and the nonce.
  const ownGas = await estimate(() => client.estimateGas({ account, to: account, data: ownerExecuteData(delegate.address, calls) }))
  const gas = ownGas + SIGNATURE_GAS + (batchNonce === 0n ? FIRST_BATCH_GAS : 0n)
  const scaled = { maxFeePerGas: (fees.maxFeePerGas * SPEED_PERCENT[speed]) / 100n, maxPriorityFeePerGas: (fees.maxPriorityFeePerGas * SPEED_PERCENT[speed]) / 100n }
  // A replacement takes the pending transaction's nonce, and outbids it. The
  // batch takes the batch nonce the pending one's has: only one can run.
  const { maxFeePerGas, maxPriorityFeePerGas } = replacing ? atLeast(scaled, minimumReplacementFees(replacing.fees)) : scaled
  const nonce = replacing?.nonce ?? pendingNonce
  if (gas * maxFeePerGas > balance) {
    const symbol = chains[chain].nativeCurrency.symbol
    throw new WalletError(
      'INSUFFICIENT_FUNDS',
      `The gas station, ${walletLabel(gasStation)}, needs up to ${formatUnits(gas * maxFeePerGas, 18)} ${symbol} on ${where} for the network fee, and has ${formatUnits(balance, 18)}`,
    )
  }
  const transaction: SponsoredTransaction = {
    chainId: batch.chainId,
    type: 'eip1559',
    to: account,
    value: 0n,
    data: executeData(batch, PLACEHOLDER_BATCH_SIGNATURE),
    nonce,
    gas,
    maxFeePerGas,
    maxPriorityFeePerGas,
  }
  return { sponsorship: { gasStation, batch }, transaction }
}

/** "Gas paid by the gas station, Gas: 0x…": for reviews and logs. */
export function gasStationText(gasStation: Wallet): string {
  return `the gas station, ${walletLabel(gasStation)} (${getAddress(gasStation.address)})`
}

/**
 * Signs a sponsored transaction: the wallet signs its batch; the network
 * checks the batch would run, with the real signature; then the gas station
 * signs the transaction carrying it. Nothing is sent here.
 */
export async function signSponsored(
  network: Network,
  transaction: SponsoredTransaction,
  sponsorship: Sponsorship,
  signer: WalletSigner,
  stationSigner: WalletSigner,
): Promise<Hex> {
  if (signer.via === 'password') report('Signing the batch…')
  const signature = await signer.signBatch(sponsorship.batch)
  const data = executeData(sponsorship.batch, signature)
  report('Checking the signed batch with the network…')
  const station = getAddress(sponsorship.gasStation.address)
  const needed = await estimate(() => network.client.estimateGas({ account: station, to: transaction.to, data }))
  if (needed > transaction.gas) {
    throw new WalletError('RPC_ERROR', `The network now estimates ${needed} gas, more than the ${transaction.gas} reviewed`, { retryable: true, hint: 'Review it again.' })
  }
  if (stationSigner.via === 'password') report('Signing the gas station’s transaction…')
  return stationSigner.signTransaction({ ...transaction, data })
}
