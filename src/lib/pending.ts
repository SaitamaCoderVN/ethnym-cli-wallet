import {
  type AccessList,
  type Address,
  formatGwei,
  getAddress,
  type Hex,
  isAddressEqual,
  parseTransaction,
  type SignedAuthorizationList,
  TransactionNotFoundError,
  type TransactionReceipt,
  TransactionReceiptNotFoundError,
} from 'viem'
import type { ActivityRecord } from '@/types/activity'
import { decodeExecute } from './batch'
import { type ChainName, chains } from './chains'
import { WalletError } from './errors'
import { connect, type Network, rpc, SPEED_PERCENT, type Speed } from './network'
import { report } from './progress'
import { defaultChain, loadSettings } from './settings-store'
import { database, insertTransactionRow, transact } from './store'

// Pending transactions: sent from here and not mined yet. Each one is kept
// from the moment it's broadcast until its nonce is used, by it or by a
// transaction sent to replace it: a speed-up (the same transaction with a
// higher fee), a cancel (0 to itself) or another send with the same nonce.
// Then the one that was mined goes into the transaction history
// (transactions.ts), if it's a send kept there, and the rest are forgotten.
// Hidden and Shamir wallets' sends aren't kept: they leave no trace here.

/** A transaction history record, before it's mined. */
export type HistoryDraft = Omit<ActivityRecord, 'id' | 'timestamp'>

export type PendingEntry = {
  chainId: number
  hash: Hex
  /** Who sent it: whose nonce it uses, and who pays the fee. */
  sender: Address
  nonce: number
  /** Whose send it is: the sender, or the wallet the gas station sent it for. */
  wallet: Address
  sentAt: number
  /** What it does, in words, for lists and logs: "0.1 ETH from Main to 0x…". */
  text: string
  /** Its transaction history record, written once it's mined. Null for what the history leaves out (raw transactions, Safe calls, cancels). */
  record: HistoryDraft | null
  /** The signed transaction, as broadcast. */
  raw: Hex
}

/** A nonce still waiting: the transaction sent with it, and any sent since to replace it. */
export type Pending = {
  chain: ChainName
  chainId: number
  sender: Address
  wallet: Address
  nonce: number
  /** The last one sent, which replaced the others: what's waiting now. */
  latest: PendingEntry
  /** Every transaction sent with this nonce, first to last. */
  sent: PendingEntry[]
  /** False when the network couldn't be asked (offline, or the RPC failed): it may be mined already. */
  checked: boolean
}

export type Fees = { maxFeePerGas: bigint; maxPriorityFeePerGas: bigint }

type Row = { chain_id: number; tx_hash: string; sender: string; nonce: number; wallet: string; sent_at: number; entry: string }
type Stored = Pick<PendingEntry, 'text' | 'record' | 'raw'>

function toEntry(row: Row): PendingEntry {
  const { text, record, raw } = JSON.parse(row.entry) as Stored
  return { chainId: row.chain_id, hash: row.tx_hash as Hex, sender: getAddress(row.sender), nonce: row.nonce, wallet: getAddress(row.wallet), sentAt: row.sent_at, text, record, raw }
}

function chainOf(chainId: number): ChainName | undefined {
  return (Object.keys(chains) as ChainName[]).find((name) => chains[name].id === chainId)
}

/** Keeps a transaction just broadcast, until it's mined or replaced. */
export function trackPending(entry: Omit<PendingEntry, 'sentAt'>): void {
  const stored: Stored = { text: entry.text, record: entry.record, raw: entry.raw }
  transact(() =>
    database()
      .query('INSERT OR IGNORE INTO pending (chain_id, tx_hash, sender, nonce, wallet, sent_at, entry) VALUES (?, ?, ?, ?, ?, ?, ?)')
      .run(entry.chainId, entry.hash.toLowerCase(), entry.sender.toLowerCase(), entry.nonce, entry.wallet.toLowerCase(), Date.now(), JSON.stringify(stored)),
  )
}

/** Entries by nonce, first sent first, in the order the nonces were first used. */
function group(rows: Row[], checked: boolean): Pending[] {
  const groups = new Map<string, PendingEntry[]>()
  for (const entry of rows.map(toEntry)) {
    const key = `${entry.chainId}:${entry.sender}:${entry.nonce}`
    groups.set(key, [...(groups.get(key) ?? []), entry])
  }
  return [...groups.values()].flatMap((sent) => {
    const first = sent[0]!
    const latest = sent.at(-1)!
    const chain = chainOf(first.chainId)
    return chain ? [{ chain, chainId: first.chainId, sender: first.sender, wallet: latest.wallet, nonce: first.nonce, latest, sent, checked }] : []
  })
}

function rowsOfNonce(chainId: number, sender: Address, nonce: number): Row[] {
  return database().query('SELECT * FROM pending WHERE chain_id = ? AND sender = ? AND nonce = ? ORDER BY id').all(chainId, sender.toLowerCase(), nonce) as Row[]
}

/**
 * Pending transactions kept here, newest first: all of them, or a wallet's
 * (its own sends, and those it sent as the gas station), on a chain or all.
 * With `check` (the default) each chain is asked first, unless offline: the
 * ones mined meanwhile go into the history, and only those still waiting
 * are returned. A chain that can't be reached keeps its own, unchecked.
 */
export async function pendingTransactions({
  wallet,
  chain,
  check = true,
  rpcUrl,
}: { wallet?: string | undefined; chain?: ChainName | undefined; check?: boolean; rpcUrl?: string | undefined } = {}): Promise<Pending[]> {
  const where: string[] = []
  const params: (string | number)[] = []
  if (wallet) {
    where.push('(wallet = ? OR sender = ?)')
    params.push(wallet.toLowerCase(), wallet.toLowerCase())
  }
  if (chain) {
    where.push('chain_id = ?')
    params.push(chains[chain].id)
  }
  const rows = database()
    .query(`SELECT * FROM pending${where.length ? ` WHERE ${where.join(' AND ')}` : ''} ORDER BY id`)
    .all(...params) as Row[]
  const groups = group(rows, false)
  const newestFirst = (list: Pending[]) => list.toSorted((a, b) => b.sent[0]!.sentAt - a.sent[0]!.sentAt)
  if (!groups.length || !check || (await loadSettings()).offlineMode) return newestFirst(groups)
  const result: Pending[] = []
  for (const name of new Set(groups.map((g) => g.chain))) {
    const here = groups.filter((g) => g.chain === name)
    try {
      const network = await connect(name, chain ? rpcUrl : undefined)
      result.push(...(await settle(network, here)).map((g) => ({ ...g, checked: true })))
    } catch {
      // The RPC is down or wrong: they stay as they are, unchecked.
      result.push(...here)
    }
  }
  return newestFirst(result)
}

/** Settles the nonces that are used, and returns the rest: still waiting. */
async function settle(network: Network, groups: Pending[]): Promise<Pending[]> {
  const { client } = network
  report(`Checking ${groups.length === 1 ? 'a pending transaction' : `${groups.length} pending transactions`} on ${chains[network.chain].name}…`)
  const senders = [...new Set(groups.map((g) => g.sender))]
  const used = new Map(await rpc(() => Promise.all(senders.map(async (s) => [s, await client.getTransactionCount({ address: s, blockTag: 'latest' })] as const))))
  const waiting: Pending[] = []
  for (const g of groups) {
    if (g.nonce < used.get(g.sender)!) await settleUsed(network, g)
    else waiting.push(g)
  }
  return waiting
}

/** A receipt, or null while there's none. */
async function receiptOf(network: Network, hash: Hex): Promise<TransactionReceipt | null> {
  return rpc(() =>
    network.client.getTransactionReceipt({ hash }).catch((error) => {
      if (error instanceof TransactionReceiptNotFoundError) return null
      throw error
    }),
  )
}

/** A used nonce: records whichever of its transactions was mined, and forgets them all. */
async function settleUsed(network: Network, g: Pending): Promise<void> {
  for (const entry of g.sent.toReversed()) {
    const receipt = await receiptOf(network, entry.hash)
    if (receipt) return settleMined(g.chainId, g.sender, g.nonce, receipt)
  }
  // A transaction sent from elsewhere used the nonce.
  transact(() => database().query('DELETE FROM pending WHERE chain_id = ? AND sender = ? AND nonce = ?').run(g.chainId, g.sender.toLowerCase(), g.nonce))
}

/**
 * A transaction with a pending nonce was mined (`receipt`): if it's a send
 * kept in the transaction history, it goes there now, and every transaction
 * kept for that nonce is forgotten. Nothing happens for one that wasn't kept.
 */
export function settleMined(chainId: number, sender: Address, nonce: number, receipt: TransactionReceipt): void {
  transact(() => {
    const db = database()
    const mined = rowsOfNonce(chainId, sender, nonce)
      .map(toEntry)
      .find((e) => e.hash.toLowerCase() === receipt.transactionHash.toLowerCase())
    if (mined?.record && receipt.status === 'success') {
      insertTransactionRow(db, { ...mined.record, txHash: mined.hash, gasPrice: receipt.effectiveGasPrice.toString(), timestamp: Date.now() })
    }
    db.query('DELETE FROM pending WHERE chain_id = ? AND sender = ? AND nonce = ?').run(chainId, sender.toLowerCase(), nonce)
  })
}

// ── Replacing one ────────────────────────────────────────────────────────────

/** What a replacement copies (a speed-up) or checks: the transaction waiting with the nonce now. */
export type TransactionFields = {
  to: Address | null
  value: bigint
  data: Hex
  gas: bigint
  accessList?: AccessList | undefined
  authorizationList?: SignedAuthorizationList | undefined
}

/** A pending transaction to replace, and what a replacement must outbid. */
export type PendingTarget = {
  network: Network
  /** The hash asked for. */
  hash: Hex
  sender: Address
  nonce: number
  /** The transaction waiting with the nonce now: the last one sent from here with it, else the one asked for. */
  current: TransactionFields
  /** Its hash: not `hash` when that one was replaced since. */
  currentHash: Hex
  /** The highest fees sent with the nonce, which a replacement must beat by 10%. */
  fees: Fees
  /** What was sent with the nonce from here, if anything. */
  pending: Pending | null
}

type FeeFields = { maxFeePerGas?: bigint | undefined; maxPriorityFeePerGas?: bigint | undefined; gasPrice?: bigint | undefined }

/** A transaction's fees per gas: a legacy one's gas price is both. */
function feesOf(tx: FeeFields): Fees {
  return { maxFeePerGas: tx.maxFeePerGas ?? tx.gasPrice ?? 0n, maxPriorityFeePerGas: tx.maxPriorityFeePerGas ?? tx.gasPrice ?? 0n }
}

function highest(list: Fees[]): Fees {
  return list.reduce((a, b) => ({ maxFeePerGas: max(a.maxFeePerGas, b.maxFeePerGas), maxPriorityFeePerGas: max(a.maxPriorityFeePerGas, b.maxPriorityFeePerGas) }), {
    maxFeePerGas: 0n,
    maxPriorityFeePerGas: 0n,
  })
}

const max = (a: bigint, b: bigint) => (a > b ? a : b)

function fieldsOf(tx: { to?: Address | null | undefined; value?: bigint | undefined; data?: Hex | undefined; input?: Hex | undefined; gas?: bigint | undefined; accessList?: AccessList | undefined; authorizationList?: SignedAuthorizationList | undefined }): TransactionFields {
  return {
    to: tx.to ? getAddress(tx.to) : null,
    value: tx.value ?? 0n,
    data: tx.data ?? tx.input ?? '0x',
    gas: tx.gas ?? 0n,
    ...(tx.accessList?.length ? { accessList: tx.accessList } : {}),
    ...(tx.authorizationList?.length ? { authorizationList: tx.authorizationList } : {}),
  }
}

/**
 * The pending transaction a hash names, on the chain it was sent on (or
 * `chain`, or the default chain, when it wasn't sent from here), checked with
 * the network: one that's mined, or whose nonce is used, can't be replaced.
 * One the RPC no longer has, but was sent from here, still can.
 */
export async function findPending(
  hash: string,
  { chain, rpcUrl, network: given }: { chain?: ChainName | undefined; rpcUrl?: string | undefined; network?: Network | undefined } = {},
): Promise<PendingTarget> {
  const wanted = hash.trim().toLowerCase() as Hex
  if (!/^0x[0-9a-f]{64}$/.test(wanted)) throw new WalletError('INVALID_INPUT', `"${hash.trim()}" isn't a transaction hash: 0x and 64 hex digits`)
  const rows = database().query('SELECT * FROM pending WHERE tx_hash = ? ORDER BY id').all(wanted) as Row[]
  const where = given?.chain ?? chain
  const local = rows.map(toEntry).find((e) => !where || e.chainId === chains[where].id) ?? (rows[0] ? toEntry(rows[0]) : null)
  const sentOn = local ? chainOf(local.chainId) : undefined
  if (where && sentOn && sentOn !== where) {
    throw new WalletError('INVALID_INPUT', `${wanted} was sent on ${chains[sentOn].name}, not ${chains[where].name}`, { hint: `Use --chain ${sentOn}.` })
  }
  const network = given ?? (await connect(sentOn ?? where ?? (await defaultChain()), rpcUrl))
  const pending = local ? (group(rowsOfNonce(local.chainId, local.sender, local.nonce), true)[0] ?? null) : null

  report(`Looking up ${wanted.slice(0, 10)}… on ${chains[network.chain].name}…`)
  const onChain = await rpc(() =>
    network.client.getTransaction({ hash: wanted }).catch((error) => {
      if (error instanceof TransactionNotFoundError) return null
      throw error
    }),
  )
  if (onChain?.blockNumber != null) {
    if (pending) await settleUsed(network, pending)
    throw new WalletError('NOT_PENDING', `${wanted} was mined in block ${onChain.blockNumber}: it's too late to replace it`)
  }
  if (!onChain && !pending) {
    throw new WalletError('NOT_FOUND', `No pending transaction ${wanted} on ${chains[network.chain].name}`, {
      hint: 'Check the chain (--chain). `ethnym transactions` lists the pending ones sent from here.',
    })
  }
  const sender = onChain ? getAddress(onChain.from) : pending!.sender
  const nonce = onChain ? onChain.nonce : pending!.nonce
  const used = await rpc(() => network.client.getTransactionCount({ address: sender, blockTag: 'latest' }))
  if (used > nonce) {
    if (pending) await settleUsed(network, pending)
    throw new WalletError('NOT_PENDING', `Nonce ${nonce} of ${sender} is used: ${wanted} was mined, or another transaction replaced it`, {
      hint: 'Nothing is waiting with that nonce now.',
    })
  }
  const latest = pending?.latest
  const current = latest ? fieldsOf(parseTransaction(latest.raw)) : fieldsOf(onChain!)
  const fees = highest([...(pending?.sent ?? []).map((e) => feesOf(parseTransaction(e.raw))), ...(onChain ? [feesOf(onChain)] : [])])
  return { network, hash: wanted, sender, nonce, current, currentHash: latest?.hash ?? wanted, fees, pending }
}

/**
 * The least a replacement pays per gas: 10% more than `fees`, both the max
 * fee and the tip (what nodes require before they swap one transaction for
 * another), and at least 1 wei more.
 */
export function minimumReplacementFees(fees: Fees): Fees {
  return { maxFeePerGas: bumped(fees.maxFeePerGas), maxPriorityFeePerGas: bumped(fees.maxPriorityFeePerGas) }
}

/** A fee 10% higher, rounded up, and at least 1 wei higher. */
function bumped(fee: bigint): bigint {
  return max((fee * 110n + 99n) / 100n, fee + 1n)
}

/** `fees`, raised to `minimum` where they're below it. */
export function atLeast(fees: Fees, minimum: Fees): Fees {
  return { maxFeePerGas: max(fees.maxFeePerGas, minimum.maxFeePerGas), maxPriorityFeePerGas: max(fees.maxPriorityFeePerGas, minimum.maxPriorityFeePerGas) }
}

/**
 * The fees for a replacement of a transaction paying `current`: the
 * network's going rate scaled by speed, raised to the minimum a replacement
 * needs; or the fees given, which must reach that minimum.
 */
export async function replacementFees(network: Network, current: Fees, { speed = 'fast', given = {} }: { speed?: Speed | undefined; given?: Partial<Fees> } = {}): Promise<Fees> {
  const minimum = minimumReplacementFees(current)
  report('Reading network fees…')
  const going = await rpc(() => network.client.estimateFeesPerGas())
  const scaled = atLeast(
    { maxFeePerGas: (going.maxFeePerGas * SPEED_PERCENT[speed]) / 100n, maxPriorityFeePerGas: (going.maxPriorityFeePerGas * SPEED_PERCENT[speed]) / 100n },
    minimum,
  )
  const fees = { maxFeePerGas: given.maxFeePerGas ?? scaled.maxFeePerGas, maxPriorityFeePerGas: given.maxPriorityFeePerGas ?? scaled.maxPriorityFeePerGas }
  for (const [key, label] of [
    ['maxFeePerGas', 'max fee'],
    ['maxPriorityFeePerGas', 'tip (priority fee)'],
  ] as const) {
    if (fees[key] < minimum[key]) {
      throw new WalletError('INVALID_INPUT', `To replace it, the ${label} must be at least ${formatGwei(minimum[key])} gwei: 10% more than its ${formatGwei(current[key])}`)
    }
  }
  if (fees.maxPriorityFeePerGas > fees.maxFeePerGas) {
    if (given.maxFeePerGas !== undefined) throw new WalletError('INVALID_INPUT', "The tip (priority fee) can't be more than the max fee")
    fees.maxFeePerGas = fees.maxPriorityFeePerGas
  }
  return fees
}

/** "up to 25.3 gwei per gas, 1.5 gwei tip". */
export function feesText(fees: Fees): string {
  return `up to ${formatGwei(fees.maxFeePerGas)} gwei per gas, ${formatGwei(fees.maxPriorityFeePerGas)} gwei tip`
}

/** The review's lines about what a replacement replaces, and its fee against the pending one's. */
export function replacementLines(target: PendingTarget, fees: Fees): string[] {
  const text = target.pending?.latest.text
  return [
    `Replaces: ${target.currentHash} (nonce ${target.nonce})${text ? `, ${text}` : ''}`,
    ...(target.currentHash !== target.hash ? [`  (It took the place of ${target.hash}.)`] : []),
    `Fee: ${feesText(fees)} (it pays ${feesText(target.fees)})`,
  ]
}

/**
 * Refuses to replace a transaction with one that would leave a signature it
 * carries valid (carriedSignature): a cancel, or a send that isn't a batch
 * for the same account (`batchFor`, which uses the same batch nonce).
 */
export function refuseLeftSignature(target: PendingTarget, batchFor: Address | null, what: 'cancel' | 'replace'): void {
  const carried = carriedSignature(target)
  if (!carried || (carried.kind === 'batch' && batchFor && isAddressEqual(carried.account, batchFor))) return
  const instead = what === 'cancel' ? 'Cancelled' : 'Replaced with something else'
  const speedUp = `Speed it up instead: \`ethnym speed-up ${target.currentHash}\``
  if (carried.kind === 'authorization') {
    throw new WalletError('UNSAFE_TRANSACTION', `${target.currentHash} carries a signed EIP-7702 authorization. ${instead}, the authorization would stay valid, and anyone could still send it`, {
      hint: `${speedUp}.`,
    })
  }
  throw new WalletError('UNSAFE_TRANSACTION', `${target.currentHash} is the gas station's transaction with ${carried.account}'s signed batch. ${instead}, the batch would stay signed, and could still be sent`, {
    hint: `${speedUp}, or send something else for that wallet through the gas station in its place (--gas-station --replace): its batch takes the same batch nonce, so only one can run.`,
  })
}

/**
 * What the waiting transaction carries that would stay valid if something
 * else replaced it: an EIP-7702 authorization (anyone can send a signed one
 * once its nonce comes up), or a batch another wallet signed for the gas
 * station to send (it stays signed until its batch nonce is used).
 */
export function carriedSignature(target: Pick<PendingTarget, 'current' | 'sender'>): { kind: 'authorization' } | { kind: 'batch'; account: Address } | null {
  const { current, sender } = target
  if (current.authorizationList?.length) return { kind: 'authorization' }
  if (current.to && !isAddressEqual(current.to, sender) && decodeExecute(current.data)) return { kind: 'batch', account: current.to }
  return null
}
