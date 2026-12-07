import {
  type Address,
  BaseError,
  encodeFunctionData,
  erc20Abi,
  erc721Abi,
  formatUnits,
  getAddress,
  type Hex,
  isAddressEqual,
  keccak256,
  parseTransaction,
  parseUnits,
  recoverTransactionAddress,
  type TransactionReceipt,
  type TransactionSerializableEIP1559,
} from 'viem'
import { hasPassphrase, isShamirWallet, walletLabel } from '@/lib/wallet-meta'
import type { ActivityRecord } from '@/types/activity'
import type { Wallet } from '@/types/wallet'
import { recordTransaction } from './transactions'
import { addLog } from './logs'
import { describeTransaction } from './agent/describe'
import { withClearSigning } from './clear-signing'
import type { TokenListToken } from './assets'
import { type ChainName, chainList, chains } from './chains'
import { contactAddress } from './contacts'
import { WalletError } from './errors'
import { releaseNonce, sentNonce, takeNextNonce } from './nonces'
import { connect, estimate, type Network, resolveTarget, rpc, SPEED_PERCENT, type Speed, type Target } from './network'
import { hostOf, report } from './progress'
import { decodeMessage, encodeMessage, messageSendGas } from './message'
import { gasStationText, prepareSponsored, requireGasStation, type Sponsorship, signSponsored } from './gas-station'
import {
  atLeast,
  findPending,
  type HistoryDraft,
  minimumReplacementFees,
  type PendingTarget,
  refuseLeftSignature,
  replacementLines,
  settleMined,
  trackPending,
} from './pending'
import { loadSettings } from './settings-store'
import { type SignerOptions, walletSigner } from './signer'
import { findWalletByLabel, loadWallets } from './wallets'

// Sending: native currency, ERC-20 tokens and ERC-721 NFTs, or a raw
// transaction from JSON. Every send is EIP-1559 with fees from the network
// (scaled by speed), a gas estimate, balance checks, and a description worked
// out from the transaction itself. A native send can carry a message
// (message.ts). In offline mode nothing touches the network: the caller gives
// the nonce and fees, and gets back a signed transaction for `ethnym
// broadcast` on an online machine. Sends are kept as pending until they're
// mined (pending.ts), and a send can take a pending one's place: its nonce,
// with a higher fee (replace.ts has speeding up and cancelling).

export { estimate, SPEED_PERCENT, type Speed } from './network'

export type Asset =
  | { kind: 'native' }
  | { kind: 'erc20'; token: TokenListToken }
  | { kind: 'erc721'; contract: Address; tokenId: bigint }

/** What an offline machine can't ask the network for. */
export type OfflineFees = { nonce: number; gas: bigint; maxFeePerGas: bigint; maxPriorityFeePerGas: bigint }

export type SendInput = {
  wallet: Wallet
  chain: ChainName
  rpcUrl?: string | undefined
  /** 0x address, ENS name, wallet label or contact name. */
  to: string
  asset: Asset
  /** Decimal amount, or "max". Not used for NFTs. */
  amount?: string | undefined
  /** Text to send with native currency, public on-chain (message.ts). Blank means none. */
  message?: string | undefined
  speed?: Speed
  /** Required in offline mode; ignored otherwise. */
  offline?: OfflineFees | undefined
  /**
   * The gas station sends it and pays the fee (gas-station.ts): the wallet,
   * delegated to Calibur or Ambire, signs a batch instead of a transaction.
   */
  gasStation?: boolean | undefined
  /**
   * The hash of a pending transaction to send this in place of: it takes
   * that one's nonce, with a higher fee. Sent by the same account (the gas
   * station, with `gasStation`). Online only.
   */
  replace?: string | undefined
}

/** What a send was sent in place of. */
export type Replaces = {
  /** The pending transaction it replaces. */
  hash: Hex
  kind: 'speed-up' | 'cancel' | 'replace'
  /** What that one does, when it was sent from here. */
  text: string | null
}

export type PreparedSend = {
  wallet: Wallet
  chain: ChainName
  recipient: Target
  asset: Asset
  /** The amount as sent, in its smallest unit (wei or token units). 1 for an NFT. */
  value: bigint
  transaction: TransactionSerializableEIP1559 & { chainId: number; nonce: number; gas: bigint }
  /** The transaction in words, as the ethnym agent's dialog shows it. */
  description: string[]
  /** Null in offline mode. */
  network: Network | null
  /** The message it carries, as sent. */
  message?: string | undefined
  /** When the gas station pays: the batch the wallet signs. `transaction` is then the gas station's. */
  sponsorship?: Sponsorship | undefined
  /** Sent in place of a pending transaction, with its nonce. */
  replaces?: Replaces | undefined
  /** Its nonce is the sender's next, as the network counted it, not one given or replaced: another send may take it first. */
  nextNonce?: boolean | undefined
  /** Whose send it is, when not `wallet`'s: a gas station's speed-up is the wallet's it sent for. */
  owner?: Address | undefined
  /** Its transaction history record, when the asset doesn't say: a speed-up keeps the send's. Null for none. */
  record?: HistoryDraft | null | undefined
  /** What it does, in words, when the asset doesn't say: for logs and the pending list. */
  text?: string | undefined
}

/** Wallet labels, then contact names, where an address goes. */
export async function findNamed(label: string) {
  return (await findWalletByLabel(label)) ?? (await contactAddress(label))
}

export function parseAmount(amount: string | undefined, decimals: number): bigint {
  const text = amount?.trim() ?? ''
  if (!/^\d+(\.\d+)?$/.test(text)) {
    throw new WalletError('INVALID_INPUT', `"${amount ?? ''}" isn't an amount: write it like 0.5, or max`)
  }
  try {
    return parseUnits(text, decimals)
  } catch {
    throw new WalletError('INVALID_INPUT', `${text} has more than ${decimals} decimals`)
  }
}

/** Builds and checks a send, without signing it. */
export async function prepareSend(input: SendInput): Promise<PreparedSend> {
  const settings = await loadSettings()
  const offline = settings.offlineMode
  const chainId = chains[input.chain].id
  const from = getAddress(input.wallet.address)
  const { asset } = input
  const text = input.message?.trim() || undefined
  const message = sendMessage(asset, input.chain, text)
  const recipient = await resolveTarget(input.to, { findWallet: findNamed })
  const max = input.amount?.trim().toLowerCase() === 'max'

  let value: bigint
  if (asset.kind === 'native') {
    value = max ? 0n : parseAmount(input.amount, chains[input.chain].nativeCurrency.decimals)
  } else if (asset.kind === 'erc20') {
    value = max ? 0n : parseAmount(input.amount, asset.token.decimals)
    if (!max && value === 0n) throw new WalletError('INVALID_INPUT', 'Amount must be greater than 0')
  } else {
    value = 1n
  }
  let call = sendCall(asset, from, recipient.address, value, message)
  let replacing: PendingTarget | undefined
  const done = (transaction: PreparedSend['transaction'], network: Network | null, notes: string[] = [], sponsorship?: Sponsorship): PreparedSend => ({
    wallet: input.wallet,
    chain: input.chain,
    recipient,
    asset,
    value,
    transaction,
    description: [...(replacing ? replacementLines(replacing, transactionFees(transaction)) : []), ...describe(transaction, asset), ...notes],
    network,
    ...(text && message ? { message: text } : {}),
    ...(sponsorship ? { sponsorship } : {}),
    ...(replacing ? { replaces: { hash: replacing.currentHash, kind: 'replace' as const, text: replacing.pending?.latest.text ?? null } } : {}),
    ...(network && !replacing ? { nextNonce: true } : {}),
  })

  if (offline && input.gasStation) {
    throw new WalletError('OFFLINE', 'The gas station sends online only: it needs the batch nonce and its own', { hint: 'Turn offline mode off, or leave out --gas-station.' })
  }
  if (offline && input.replace) {
    throw new WalletError('OFFLINE', 'Replacing a pending transaction reads it from the network', {
      hint: 'Turn offline mode off, or sign one offline with its --nonce and a fee at least 10% higher.',
    })
  }
  if (offline) {
    if (!input.offline) {
      throw new WalletError('INVALID_INPUT', 'Offline mode needs the nonce, gas limit and fees', {
        hint: 'Pass --nonce, --gas, --max-fee and --priority-fee (gwei), or turn offline mode off.',
      })
    }
    if (max) throw new WalletError('INVALID_INPUT', "\"max\" needs the balance, which offline mode can't read")
    if (message && input.offline.gas < messageSendGas(message)) {
      throw new WalletError('INVALID_INPUT', `With this message, the gas limit must be at least ${messageSendGas(message)}`)
    }
    const transaction = { chainId, type: 'eip1559' as const, ...call, ...input.offline }
    const unchecked = message ? [`Note: offline, ethnym can't check that ${recipient.address} isn't a contract, which would read the message as a call`] : []
    return done(transaction, null, unchecked)
  }

  const network = await connect(input.chain, input.rpcUrl)
  const { client } = network
  const speed = SPEED_PERCENT[input.speed ?? 'normal']
  if (input.replace) replacing = await replaceTarget(network, input)
  if (message) await refuseMessageToContract(network, recipient)

  if (asset.kind === 'erc20') {
    report(`Checking your ${asset.token.symbol} balance…`)
    const held = await rpc(() => client.readContract({ address: call.to, abi: erc20Abi, functionName: 'balanceOf', args: [from] }))
    if (max) {
      if (held === 0n) throw new WalletError('INSUFFICIENT_FUNDS', `No ${asset.token.symbol} to send`)
      value = held
      call = sendCall(asset, from, recipient.address, value, message)
    } else if (value > held) {
      throw new WalletError('INSUFFICIENT_FUNDS', `Only ${formatUnits(held, asset.token.decimals)} ${asset.token.symbol} available`)
    }
  }
  if (asset.kind === 'erc721') {
    report(`Checking this wallet owns #${asset.tokenId}…`)
    const owner = await estimate(() => client.readContract({ address: call.to, abi: erc721Abi, functionName: 'ownerOf', args: [asset.tokenId] }))
    if (getAddress(owner) !== from) throw new WalletError('NOT_OWNER', `Token #${asset.tokenId} is owned by ${getAddress(owner)}, not this wallet`)
  }

  if (input.gasStation) {
    // The wallet pays only what it sends; the gas station pays the fee.
    if (asset.kind === 'native') {
      report('Reading your balance…')
      const balance = await rpc(() => client.getBalance({ address: from }))
      const symbol = chains[input.chain].nativeCurrency.symbol
      if (max) {
        if (balance === 0n) throw new WalletError('INSUFFICIENT_FUNDS', `No ${symbol} to send`)
        value = balance
        call = { ...call, value }
      } else if (value > balance) {
        throw new WalletError('INSUFFICIENT_FUNDS', `This sends ${formatUnits(value, 18)} ${symbol}, and the wallet has ${formatUnits(balance, 18)}`)
      }
    }
    const { sponsorship, transaction } = await prepareSponsored({
      network,
      wallet: input.wallet,
      chain: input.chain,
      calls: [{ to: call.to, value: call.value, data: call.data ?? '0x' }],
      speed: input.speed,
      replacing: replacing && { nonce: replacing.nonce, fees: replacing.fees },
    })
    return done(transaction, network, [`Paid for by ${gasStationText(sponsorship.gasStation)}`], sponsorship)
  }

  report('Reading network fees, the nonce and your balance…')
  const [fees, pendingNonce, balance] = await rpc(() =>
    Promise.all([
      client.estimateFeesPerGas(),
      client.getTransactionCount({ address: from, blockTag: 'pending' }),
      client.getBalance({ address: from }),
    ]),
  )
  const scaled = { maxFeePerGas: (fees.maxFeePerGas * speed) / 100n, maxPriorityFeePerGas: (fees.maxPriorityFeePerGas * speed) / 100n }
  // A replacement takes the pending one's nonce, and outbids it.
  const { maxFeePerGas, maxPriorityFeePerGas } = replacing ? atLeast(scaled, minimumReplacementFees(replacing.fees)) : scaled
  const nonce = replacing?.nonce ?? pendingNonce
  // A "max" send is estimated with 1 wei, as moving ETH can cost more than
  // moving none (Sepolia's newer gas rules), then sends what's left after the fee.
  report('Estimating gas…')
  const gas = await estimate(() => client.estimateGas({ account: from, ...call, ...(asset.kind === 'native' && max ? { value: 1n } : {}) }))
  const fee = gas * maxFeePerGas
  const symbol = chains[input.chain].nativeCurrency.symbol

  if (asset.kind === 'native' && max) {
    if (balance <= fee) throw new WalletError('INSUFFICIENT_FUNDS', `${formatUnits(balance, 18)} ${symbol} doesn't cover the network fee`)
    value = balance - fee
    call = { ...call, value }
  } else if (call.value + fee > balance) {
    throw new WalletError('INSUFFICIENT_FUNDS', `This needs up to ${formatUnits(call.value + fee, 18)} ${symbol} with the fee, and the wallet has ${formatUnits(balance, 18)}`)
  }

  return done({ chainId, type: 'eip1559' as const, ...call, nonce, gas, maxFeePerGas, maxPriorityFeePerGas }, network)
}

/**
 * The pending transaction a send replaces: sent by the same account (the
 * gas station, when it pays), and not carrying a signature that would stay
 * valid without it (carriedSignature).
 */
async function replaceTarget(network: Network, input: SendInput): Promise<PendingTarget> {
  const target = await findPending(input.replace ?? '', { network })
  const wallet = getAddress(input.wallet.address)
  const station = input.gasStation ? getAddress((await requireGasStation(input.wallet)).address) : null
  if (!isAddressEqual(target.sender, station ?? wallet)) {
    const hint =
      station && isAddressEqual(target.sender, wallet)
        ? 'The wallet sent it and paid itself: leave out --gas-station.'
        : !station && target.pending && !isAddressEqual(target.pending.wallet, target.sender) && isAddressEqual(target.pending.wallet, wallet)
          ? 'The gas station sent it for this wallet: add --gas-station.'
          : `Send it from that account: --wallet ${target.sender}.`
    throw new WalletError('INVALID_INPUT', `${target.hash} was sent by ${target.sender}, and only the account that sent it can replace it`, { hint })
  }
  refuseLeftSignature(target, station ? wallet : null, 'replace')
  return target
}

/** A transaction's fees per gas. */
export function transactionFees(transaction: { maxFeePerGas?: bigint | undefined; maxPriorityFeePerGas?: bigint | undefined }) {
  return { maxFeePerGas: transaction.maxFeePerGas ?? 0n, maxPriorityFeePerGas: transaction.maxPriorityFeePerGas ?? 0n }
}

/**
 * A message on its own: a send of 0 in the native currency whose data is the
 * text (message.ts), so it costs only the network fee.
 */
export async function prepareMessage(input: Omit<SendInput, 'asset' | 'amount' | 'message'> & { message: string }): Promise<PreparedSend> {
  if (!input.message.trim()) throw new WalletError('INVALID_INPUT', 'Write a message to send')
  return prepareSend({ ...input, asset: { kind: 'native' }, amount: '0' })
}

/** The call that sends `asset` from `from` to `to`. A native send's data is its message, if it has one. */
export function sendCall(asset: Asset, from: Address, to: Address, value: bigint, message?: Hex): { to: Address; value: bigint; data?: Hex } {
  if (asset.kind === 'native') return { to, value, ...(message ? { data: message } : {}) }
  if (asset.kind === 'erc20') return { to: getAddress(asset.token.address), value: 0n, data: transferData(to, value) }
  return { to: getAddress(asset.contract), value: 0n, data: encodeFunctionData({ abi: erc721Abi, functionName: 'safeTransferFrom', args: [from, to, asset.tokenId] }) }
}

/** A send's message as bytes (message.ts), or undefined for none. Only native sends carry one. */
export function sendMessage(asset: Asset, chain: ChainName, text: string | undefined): Hex | undefined {
  const message = encodeMessage(text)
  if (message && asset.kind !== 'native') {
    throw new WalletError('INVALID_INPUT', `Only ${chains[chain].nativeCurrency.symbol} sends carry a message`, { hint: 'Send it without one.' })
  }
  return message
}

/** A contract would read a message as a call to it, so messages only go to addresses without code. */
export async function refuseMessageToContract(network: Network, recipient: Target): Promise<void> {
  report(`Checking ${recipient.address} isn't a contract…`)
  const code = await rpc(() => network.client.getCode({ address: recipient.address }))
  if (!code || code === '0x') return
  const what = code.toLowerCase().startsWith('0xef0100') ? "runs a contract's code (an EIP-7702 delegation)" : 'is a contract'
  throw new WalletError('INVALID_INPUT', `${targetText(recipient)} ${what}, which would read the message as a call`, { hint: 'Send it without a message.' })
}

/**
 * Builds and checks a contract call from a wallet, such as deploying a Safe or
 * executing a Safe transaction: network fees, the nonce, a gas estimate (which
 * fails with the reason when the call would revert), and the wallet's balance
 * for the value and the fee. Online only.
 */
export async function prepareCall({
  wallet,
  chain,
  rpcUrl,
  network: given,
  call,
  speed = 'normal',
}: {
  wallet: Wallet
  chain: ChainName
  rpcUrl?: string | undefined
  network?: Network | undefined
  call: { to: Address; value: bigint; data: Hex }
  speed?: Speed | undefined
}): Promise<PreparedSend> {
  const network = given ?? (await connect(chain, rpcUrl))
  const { client } = network
  const from = getAddress(wallet.address)
  report('Reading network fees, the nonce and the balance for the fee…')
  const [fees, nonce, balance] = await rpc(() =>
    Promise.all([client.estimateFeesPerGas(), client.getTransactionCount({ address: from, blockTag: 'pending' }), client.getBalance({ address: from })]),
  )
  const maxFeePerGas = (fees.maxFeePerGas * SPEED_PERCENT[speed]) / 100n
  const maxPriorityFeePerGas = (fees.maxPriorityFeePerGas * SPEED_PERCENT[speed]) / 100n
  report('Estimating gas…')
  // A little headroom: Safe execution spends gas the estimate can't always see.
  const gas = ((await estimate(() => client.estimateGas({ account: from, ...call }))) * 120n) / 100n
  const symbol = chains[chain].nativeCurrency.symbol
  if (call.value + gas * maxFeePerGas > balance) {
    throw new WalletError(
      'INSUFFICIENT_FUNDS',
      `${walletLabel(wallet)} needs up to ${formatUnits(call.value + gas * maxFeePerGas, 18)} ${symbol} for this, and has ${formatUnits(balance, 18)}`,
    )
  }
  const transaction = { chainId: chains[chain].id, type: 'eip1559' as const, ...call, nonce, gas, maxFeePerGas, maxPriorityFeePerGas }
  return {
    wallet,
    chain,
    recipient: { address: getAddress(call.to), ensName: null, walletLabel: null },
    asset: { kind: 'native' },
    value: call.value,
    transaction,
    description: describeTransaction(transaction),
    network,
    nextNonce: true,
  }
}

export function transferData(to: Address, amount: bigint): Hex {
  return encodeFunctionData({ abi: erc20Abi, functionName: 'transfer', args: [to, amount] })
}

function describe(transaction: TransactionSerializableEIP1559, asset: Asset) {
  return describeTransaction(transaction, asset.kind === 'erc20' ? { symbol: asset.token.symbol, decimals: asset.token.decimals } : undefined)
}

export type SendResult = {
  hash: Hex
  /** The signed transaction, for `ethnym broadcast`. */
  signedTransaction: Hex
  broadcast: boolean
  /** "success" or "reverted" once mined; null when not waited for, not broadcast, or replaced. */
  status: 'success' | 'reverted' | null
  /** Another transaction with its nonce, mined instead: a speed-up, cancel or replacement sent meanwhile. Null otherwise. */
  replacedBy: Hex | null
  explorerUrl: string | null
  /** How it was signed: by the ethnym agent, or with the password here. */
  signedWith: 'agent' | 'password'
}

/** A broadcast transaction, before it's mined. */
export type Broadcast = { hash: Hex; chain: ChainName; sender: Address; nonce: number; explorerUrl: string | null }

/**
 * Signs a prepared send and, unless offline, broadcasts it and (with `wait`)
 * waits for it to be mined. Until then it's kept as pending (pending.ts), and
 * once mined, a successful send goes into the transaction history. A hidden
 * or Shamir wallet's sends are neither: they leave no trace on the device.
 */
export async function executeSend(
  prepared: PreparedSend,
  signerOptions: SignerOptions = {},
  opts: {
    wait?: boolean
    /** Add it to the transaction history (successful native, token and NFT sends). */
    record?: boolean
    /** Add it to the logs. False when the caller logs it in its own words (Safe actions). */
    log?: boolean
    signer?: Awaited<ReturnType<typeof walletSigner>> | undefined
    /** The gas station's password, from the UI's own field, when it pays (`prepared.sponsorship`). */
    gasStationPassword?: string | undefined
    /** Called once it's broadcast, before waiting: the app offers to speed it up from then on. */
    onBroadcast?: ((sent: Broadcast) => void) | undefined
  } = {},
): Promise<SendResult> {
  const { wait = true, record = true, log = true, signer: unlocked } = opts
  const { sponsorship, replaces } = prepared
  const hint = tokenHint(prepared)
  const signer = unlocked ?? (await walletSigner(prepared.wallet, { ...signerOptions, hint }))
  if (signer.address.toLowerCase() !== prepared.wallet.address.toLowerCase()) {
    throw new WalletError('INVALID_SECRET', "The unlocked key isn't this wallet's")
  }
  // The gas station sends a sponsored one: its nonce, its fee.
  const sender = getAddress(sponsorship ? sponsorship.gasStation.address : prepared.wallet.address)
  // On the sender's next nonce: take it now, so another send from this device can't (nonces.ts).
  const taking = prepared.nextNonce ? prepared.network : null
  const transaction = taking ? await takeNextNonce(taking, sender, prepared.transaction) : prepared.transaction
  const giveBack = (error: unknown): never => {
    if (taking) releaseNonce(transaction.chainId, sender, transaction.nonce)
    throw error
  }
  let signedTransaction: Hex
  try {
    if (sponsorship && prepared.network) {
      const stationSigner = await walletSigner(sponsorship.gasStation, { password: opts.gasStationPassword, hint })
      signedTransaction = await signSponsored(prepared.network, transaction as Parameters<typeof signSponsored>[1], sponsorship, signer, stationSigner)
    } else {
      if (signer.via === 'password') report('Signing…')
      signedTransaction = await signer.signTransaction(transaction)
    }
  } catch (error) {
    return giveBack(error)
  }
  const hash = keccak256(signedTransaction)
  const text = prepared.text ?? sendText(prepared)
  const base = { hash, signedTransaction, signedWith: signer.via, explorerUrl: explorerUrl(transaction.chainId, hash), replacedBy: null }
  if (!prepared.network) {
    if (log) {
      await addLog({ action: 'sign', text: `Signed, offline and not sent: ${text}`, wallets: [prepared.wallet], chain: prepared.chain, txHash: hash })
    }
    return { ...base, broadcast: false, status: null, explorerUrl: null }
  }

  const { nonce } = transaction
  await broadcastRaw(prepared.network, signedTransaction, { replacing: Boolean(replaces), nextNonce: Boolean(taking) }).catch(giveBack)
  if (taking) sentNonce(transaction.chainId, sender, nonce)
  if (!isSessionWallet(prepared.wallet)) {
    trackPending({
      chainId: transaction.chainId,
      hash,
      sender,
      nonce,
      wallet: prepared.owner ?? getAddress(prepared.wallet.address),
      text,
      record: prepared.record !== undefined ? prepared.record : record ? activityRecord(prepared, hash, null) : null,
      raw: signedTransaction,
    })
  }
  opts.onBroadcast?.({ hash, chain: prepared.chain, sender, nonce, explorerUrl: base.explorerUrl })
  const receipt = wait
    ? await waitForReceipt(prepared.network, hash, { from: sender, nonce, to: transaction.to ?? null, value: transaction.value ?? 0n, input: transaction.data ?? '0x' })
    : null
  const replacedBy = receipt && receipt.transactionHash.toLowerCase() !== hash ? receipt.transactionHash : null
  if (receipt) settleMined(transaction.chainId, sender, nonce, receipt)
  if (log) {
    const outcome = replacedBy
      ? ` (${replacedBy} took its place and was mined)`
      : receipt?.status === 'reverted'
        ? ' (it reverted)'
        : receipt
          ? ''
          : ' (not waited for)'
    const paid = sponsorship ? `, gas paid by ${gasStationText(sponsorship.gasStation)}` : ''
    const old = replaces && `${replaces.hash}${replaces.text ? ` (${replaces.text})` : ''}`
    await addLog({
      action: replaces ? (`send.${replaces.kind}` as const) : 'send',
      text:
        replaces?.kind === 'speed-up'
          ? `Sped up ${old}: sent it again with a higher fee${outcome}`
          : replaces?.kind === 'cancel'
            ? `Cancelled ${old}: sent ${text} in its place${outcome}`
            : `Sent ${text}${paid}${old ? ` in place of ${old}` : ''}${outcome}`,
      wallets: sponsorship ? [prepared.wallet, sponsorship.gasStation] : [prepared.wallet],
      chain: prepared.chain,
      txHash: hash,
    })
  }
  if (receipt?.status === 'reverted' && !replacedBy) {
    throw new WalletError('TX_REVERTED', `The transaction was mined but reverted: ${hash}`, { hint: base.explorerUrl ?? undefined })
  }
  return { ...base, broadcast: true, status: receipt && !replacedBy ? receipt.status : null, replacedBy }
}

/** A token's symbol and decimals, for describing a transfer of it before signing: from the asset, or the history record a speed-up keeps. */
function tokenHint(prepared: PreparedSend) {
  const { asset, record } = prepared
  if (asset.kind === 'erc20') return { symbol: asset.token.symbol, decimals: asset.token.decimals }
  if (record?.type === 'erc20' && record.tokenSymbol) return { symbol: record.tokenSymbol, decimals: record.tokenDecimals }
  return undefined
}

/** What's sent, in words: "0.1 ETH", "25 USDC", "the NFT #7 of 0x…". */
export function amountText(asset: Asset, value: bigint, chain: ChainName): string {
  if (asset.kind === 'erc20') return `${formatUnits(value, asset.token.decimals)} ${asset.token.symbol}`
  if (asset.kind === 'erc721') return `the NFT #${asset.tokenId} of ${getAddress(asset.contract)}`
  return `${formatUnits(value, 18)} ${chains[chain].nativeCurrency.symbol}`
}

/** A recipient with its full address: "0x… (vitalik.eth)". */
export function targetText(target: Target): string {
  return `${target.address}${target.ensName ? ` (${target.ensName})` : ''}`
}

/** A send in words, for the logs: "0.1 ETH from Main to 0x… (vitalik.eth)". */
function sendText(prepared: PreparedSend): string {
  const { asset, recipient, value, transaction } = prepared
  const from = `from ${walletLabel(prepared.wallet)}`
  // A gas station's transaction carries the batch: the send is in it, not a contract call of the wallet's.
  if (asset.kind === 'native' && !prepared.message && !prepared.sponsorship && transaction.data && transaction.data !== '0x') {
    return `a transaction ${from} to the contract ${targetText(recipient)}${value > 0n ? `, with ${amountText(asset, value, prepared.chain)}` : ''}`
  }
  if (asset.kind === 'native' && value === 0n && prepared.message) return `a message ${from} to ${targetText(recipient)}`
  return `${amountText(asset, value, prepared.chain)} ${from} to ${targetText(recipient)}${prepared.message ? ', with a message' : ''}`
}

/** A hidden or Shamir wallet: it leaves no trace on the device. */
export function isSessionWallet(wallet: Wallet) {
  return hasPassphrase(wallet) || isShamirWallet(wallet)
}

function activityRecord(prepared: PreparedSend, hash: Hex, receipt: TransactionReceipt | null): Omit<ActivityRecord, 'id' | 'timestamp'> {
  const { asset, recipient, transaction } = prepared
  const common = {
    txHash: hash,
    from: getAddress(prepared.wallet.address),
    to: recipient.address,
    chainId: transaction.chainId,
    gasPrice: (receipt?.effectiveGasPrice ?? transaction.maxFeePerGas ?? 0n).toString(),
    ...(recipient.ensName ? { ensName: recipient.ensName } : {}),
    ...(prepared.message ? { message: prepared.message } : {}),
  }
  if (asset.kind === 'native') return { ...common, type: 'native', nativeValue: prepared.value.toString() }
  if (asset.kind === 'erc20') {
    return {
      ...common,
      type: 'erc20',
      tokenValue: prepared.value.toString(),
      tokenAddress: asset.token.address,
      tokenSymbol: asset.token.symbol,
      tokenDecimals: asset.token.decimals,
    }
  }
  return { ...common, type: 'erc721', tokenAddress: getAddress(asset.contract), nftId: asset.tokenId.toString() }
}

export function explorerUrl(chainId: number, hash: string): string | null {
  const explorer = chainList.find((c) => c.id === chainId)?.blockExplorers?.default.url
  return explorer ? `${explorer}/tx/${hash}` : null
}

/**
 * Sends a signed transaction to the network. A node that turns it down says
 * why, in coded errors: a replacement doesn't outbid the pending one enough,
 * or its nonce was used meanwhile; a transaction that took the sender's next
 * nonce finds another took it first (a higher fee would replace that one, so
 * the hint doesn't say so); the account can't pay. A node that already has this very transaction
 * waiting has it: that's sent.
 */
export async function broadcastRaw(
  network: Network,
  serializedTransaction: Hex,
  { replacing = false, nextNonce = false }: { replacing?: boolean; /** Its nonce was the sender's next, as read from the network (PreparedSend.nextNonce). */ nextNonce?: boolean } = {},
): Promise<void> {
  report(`Broadcasting to ${hostOf(network.rpcUrl)}…`)
  try {
    await network.client.sendRawTransaction({ serializedTransaction })
  } catch (error) {
    // viem keeps the node's own words in the details.
    const said = error instanceof BaseError ? `${error.shortMessage} ${error.details ?? ''}` : String(error)
    const words = error instanceof BaseError ? error.details || error.shortMessage : String(error)
    if (/already known|known transaction/i.test(said)) return
    if (nextNonce && /replacement transaction underpriced|replacement.*underpriced|nonce too low/i.test(said)) {
      throw new WalletError('NONCE_USED', `Another transaction from this account took its nonce first (the node says: ${words})`, {
        retryable: true,
        hint: 'Send it again: it takes the next nonce. `ethnym transactions` lists what this device sent.',
      })
    }
    if (/replacement transaction underpriced|replacement.*underpriced/i.test(said)) {
      throw new WalletError('REPLACEMENT_UNDERPRICED', "The network wants a higher fee to replace the pending transaction than this one's", {
        hint: 'Try again with a higher fee: --speed fast, or --max-fee and --priority-fee.',
      })
    }
    if (replacing && /nonce too low|already been used|nonce.*used/i.test(said)) {
      throw new WalletError('NOT_PENDING', 'The pending transaction was mined, or replaced, before this one reached the network', {
        hint: 'Nothing is waiting with that nonce now.',
      })
    }
    if (/insufficient funds/i.test(said)) {
      throw new WalletError('INSUFFICIENT_FUNDS', `The account can't pay for this now (the node says: ${words})`, {
        hint: 'A transaction sent meanwhile may have spent it: check the balance, then send it again.',
      })
    }
    return rpc(() => Promise.reject(error))
  }
}

/** The sent transaction's sender, nonce and call: they find a transaction that took its place. */
export type SentTransaction = { from: Address; nonce: number; to?: Address | null | undefined; value?: bigint | undefined; input?: Hex | undefined }

/**
 * Waits up to 3 minutes for a transaction to be mined, and returns its
 * receipt; or, given what was sent, the receipt of a transaction that took
 * its place (sped up, cancelled or replaced with the same nonce): check
 * `transactionHash`.
 */
export async function waitForReceipt(network: Network, hash: Hex, sent?: SentTransaction): Promise<TransactionReceipt> {
  const started = Date.now()
  const tick = () => report(`Sent ${hash.slice(0, 10)}…, waiting for it to be mined (${Math.round((Date.now() - started) / 1000)}s)…`)
  tick()
  const timer = setInterval(tick, 1000)
  try {
    const receipt = await network.client.waitForTransactionReceipt({ hash, timeout: 180_000, ...(sent ? { replacement: sent } : {}) })
    report(
      receipt.transactionHash.toLowerCase() === hash.toLowerCase()
        ? `Mined in block ${receipt.blockNumber}`
        : `${receipt.transactionHash.slice(0, 10)}… took its place, mined in block ${receipt.blockNumber}`,
    )
    return receipt
  } catch (error) {
    if (error instanceof BaseError && /timed out|timeout/i.test(error.shortMessage)) {
      throw new WalletError('TX_TIMEOUT', `Sent, but not mined within 3 minutes: ${hash}`, {
        retryable: false,
        hint: `It's still pending and may be mined yet. To hurry it, \`ethnym speed-up ${hash}\`; to stop it, \`ethnym cancel ${hash}\`.`,
      })
    }
    return rpc(() => Promise.reject(error))
  } finally {
    clearInterval(timer)
  }
}

// ── Raw transactions ─────────────────────────────────────────────────────────

/** The web wallet's "Sign" form: unsigned transaction fields as JSON. */
export type RawTransactionInput = {
  to: string
  chainId: number
  value?: string
  data?: string
  gas?: string
  maxFeePerGas?: string
  maxPriorityFeePerGas?: string
  nonce?: number
}

/** The web wallet's check, with numbers as hex or decimal strings. */
export function parseRawTransaction(json: string): RawTransactionInput {
  let value: unknown
  try {
    value = JSON.parse(json)
  } catch {
    throw new WalletError('INVALID_INPUT', 'Invalid JSON format')
  }
  const tx = value as Record<string, unknown>
  if (!tx || typeof tx !== 'object' || typeof tx.to !== 'string') throw new WalletError('INVALID_INPUT', "Missing 'to' address")
  if (typeof tx.chainId !== 'number') throw new WalletError('INVALID_INPUT', "Missing or invalid 'chainId' (must be a number)")
  return tx as RawTransactionInput
}

function bigintField(tx: RawTransactionInput, field: 'value' | 'gas' | 'maxFeePerGas' | 'maxPriorityFeePerGas'): bigint | undefined {
  const text = tx[field]
  if (text === undefined) return undefined
  try {
    return BigInt(text)
  } catch {
    throw new WalletError('INVALID_INPUT', `'${field}' must be a hex or decimal integer`)
  }
}

/** Prepares a raw transaction for a wallet, filling in what the network knows (unless offline). */
export async function prepareRawSend(wallet: Wallet, raw: RawTransactionInput, rpcUrl?: string): Promise<PreparedSend> {
  const chain = (Object.keys(chains) as ChainName[]).find((name) => chains[name].id === raw.chainId)
  if (!chain) throw new WalletError('INVALID_INPUT', `Chain ${raw.chainId} isn't supported`, { hint: `Supported: ${chainList.map((c) => c.id).join(', ')}` })
  const recipient = await resolveTarget(raw.to, { findWallet: findNamed })
  const from = getAddress(wallet.address)
  const call = { to: recipient.address, value: bigintField(raw, 'value') ?? 0n, ...(raw.data ? { data: raw.data as Hex } : {}) }
  const given = {
    nonce: raw.nonce,
    gas: bigintField(raw, 'gas'),
    maxFeePerGas: bigintField(raw, 'maxFeePerGas'),
    maxPriorityFeePerGas: bigintField(raw, 'maxPriorityFeePerGas'),
  }
  const asset: Asset = { kind: 'native' }
  if ((await loadSettings()).offlineMode) {
    if (given.nonce === undefined || given.gas === undefined || given.maxFeePerGas === undefined || given.maxPriorityFeePerGas === undefined) {
      throw new WalletError('INVALID_INPUT', 'Offline, the JSON needs nonce, gas, maxFeePerGas and maxPriorityFeePerGas')
    }
    const transaction = { chainId: raw.chainId, type: 'eip1559' as const, ...call, ...(given as OfflineFees) }
    const description = await withClearSigning((clear) => describeTransaction(transaction, undefined, clear))
    return { wallet, chain, recipient, asset, value: call.value, transaction, description, network: null }
  }
  const network = await connect(chain, rpcUrl)
  const { client } = network
  report('Filling in the nonce, gas and fees…')
  const fees = given.maxFeePerGas === undefined || given.maxPriorityFeePerGas === undefined ? await rpc(() => client.estimateFeesPerGas()) : undefined
  const transaction = {
    chainId: raw.chainId,
    type: 'eip1559' as const,
    ...call,
    nonce: given.nonce ?? (await rpc(() => client.getTransactionCount({ address: from, blockTag: 'pending' }))),
    gas: given.gas ?? (await estimate(() => client.estimateGas({ account: from, ...call }))),
    maxFeePerGas: given.maxFeePerGas ?? fees!.maxFeePerGas,
    maxPriorityFeePerGas: given.maxPriorityFeePerGas ?? fees!.maxPriorityFeePerGas,
  }
  const description = await withClearSigning((clear) => describeTransaction(transaction, undefined, clear))
  return { wallet, chain, recipient, asset, value: call.value, transaction, description, network, nextNonce: given.nonce === undefined }
}

// ── Broadcasting ─────────────────────────────────────────────────────────────

export type BroadcastResult = { hash: Hex; from: Address; chainId: number; status: 'success' | 'reverted' | null; explorerUrl: string | null }

/**
 * Broadcasts a transaction signed elsewhere (in offline mode, say). When it's
 * from a saved wallet, a successful native, token or NFT send is recorded.
 */
export async function broadcast(signedTransaction: Hex, { rpcUrl, wait = true }: { rpcUrl?: string | undefined; wait?: boolean } = {}): Promise<BroadcastResult> {
  let parsed: ReturnType<typeof parseTransaction>
  let from: Address
  try {
    parsed = parseTransaction(signedTransaction)
    from = await recoverTransactionAddress({ serializedTransaction: signedTransaction as never })
  } catch {
    throw new WalletError('INVALID_INPUT', "That isn't a signed transaction")
  }
  const chain = (Object.keys(chains) as ChainName[]).find((name) => chains[name].id === parsed.chainId)
  if (!chain) throw new WalletError('INVALID_INPUT', `Chain ${parsed.chainId} isn't supported`)
  const network = await connect(chain, rpcUrl)
  const hash = keccak256(signedTransaction)
  await broadcastRaw(network, signedTransaction)
  const receipt = wait ? await waitForReceipt(network, hash) : null

  const wallet = (await loadWallets()).find((w) => w.address.toLowerCase() === from.toLowerCase())
  // Logged only when it's from a wallet saved here: a hidden wallet's never is.
  const outcome = receipt?.status === 'reverted' ? ' (it reverted)' : receipt ? '' : ' (not waited for)'
  await addLog({
    action: 'broadcast',
    text: `Broadcast a transaction signed elsewhere, from ${from}${parsed.to ? ` to ${getAddress(parsed.to)}` : ''}${outcome}`,
    wallets: [from],
    chain,
    txHash: hash,
  })
  // Native sends are recorded, with a message when they carry one to an
  // address without code; for others the token's details aren't in the transaction.
  if (wallet && receipt?.status === 'success' && parsed.to) {
    const to = getAddress(parsed.to)
    const message = parsed.data && parsed.data !== '0x' ? decodeMessage(parsed.data) : undefined
    const plain = !parsed.data || parsed.data === '0x' || (message !== undefined && ((await rpc(() => network.client.getCode({ address: to }))) ?? '0x') === '0x')
    if (plain) {
      await recordTransaction({
        txHash: hash,
        from,
        to,
        chainId: parsed.chainId!,
        type: 'native',
        nativeValue: (parsed.value ?? 0n).toString(),
        gasPrice: receipt.effectiveGasPrice.toString(),
        ...(message !== undefined ? { message } : {}),
      })
    }
  }
  return { hash, from, chainId: parsed.chainId!, status: receipt?.status ?? null, explorerUrl: explorerUrl(parsed.chainId!, hash) }
}

