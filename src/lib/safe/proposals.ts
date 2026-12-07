import { type Address, decodeFunctionData, erc20Abi, erc721Abi, formatUnits, getAddress, type Hex, isAddressEqual } from 'viem'
import { isPasskeyWallet, walletLabel } from '@/lib/wallet-meta'
import type { SafeProposalRecord } from '@/types/safe'
import type { Wallet } from '@/types/wallet'
import { recordTransaction } from '../transactions'
import { addLog } from '../logs'
import { describeSafeTx, isRejection } from '../agent/describe'
import { withClearSigning } from '../clear-signing'
import { decodeMessage } from '../message'
import { type ChainName, chainNames, chains } from '../chains'
import { WalletError } from '../errors'
import { connect, type Network, rpc } from '../network'
import { report } from '../progress'
import { executeSend, explorerUrl, type PreparedSend, prepareCall, type SendResult, type Speed } from '../send'
import { defaultChain } from '../settings-store'
import { lockedSignersError, type SignerOptions, walletSigner } from '../signer'
import { readStore, updateStore } from '../store'
import { loadState, loadWallets } from '../wallets'
import { safeAbi } from './abi'
import {
  approvalCall,
  decodeApproval,
  decodeExecTransaction,
  execTransactionCall,
  type OwnerSignature,
  packSignatures,
  plainSafeTx,
  type SafeTx,
  safeTxFromJson,
  safeTxHashes,
  safeTxToJson,
  safeTxTypedData,
} from './safe-tx'
import { loadSafes } from './safes'
import { readSafeState, type SafeState } from './state'

// Signing from several devices, on-chain only. Each signer approves a Safe
// transaction with the Safe's own approveHash, sent from their wallet (they
// pay its fee), and the approval carries the whole Safe transaction. So the
// first approval is the proposal: whoever has its transaction hash can read the
// Safe transaction from the chain, check it hashes to what was approved, and
// approve it too. Who has approved is the Safe's own state (approvedHashes).
// When the approvals and the signers on a device reach the threshold, that
// device executes instead of approving. No server is involved: people pass the
// link along however they like.

type Hint = { symbol?: string | undefined; decimals?: number | undefined }

// ── Links ────────────────────────────────────────────────────────────────────

/** Where a proposal is: an approval transaction, and its network when known. */
export type ProposalRef = { chain: ChainName | null; txHash: Hex }

const TX_HASH = /(?:^|[^0-9a-fA-Fx])(0x[0-9a-fA-F]{64})(?![0-9a-fA-F])/

/**
 * Reads a link to a proposal from whatever another signer sent: "base:0x…",
 * the command ethnym printed, an explorer link (https://basescan.org/tx/0x…),
 * or a bare transaction hash (its network is looked up).
 */
export function parseRef(input: string): ProposalRef {
  const text = input.trim()
  for (const chain of chainNames) {
    const explorer = chains[chain].blockExplorers?.default.url
    if (!explorer) continue
    const host = new URL(explorer).host.replace(/\./g, '\\.')
    const match = text.match(new RegExp(`https?://(?:www\\.)?${host}/tx/(0x[0-9a-fA-F]{64})(?![0-9a-fA-F])`, 'i'))
    if (match) return { chain, txHash: match[1]!.toLowerCase() as Hex }
  }
  const named = text.match(/([a-zA-Z][a-zA-Z-]*):(0x[0-9a-fA-F]{64})(?![0-9a-fA-F])/)
  if (named) {
    const chain = named[1]!.toLowerCase()
    if (!(chainNames as string[]).includes(chain)) throw new WalletError('INVALID_INPUT', `Unknown network: ${named[1]}`, { hint: `Networks: ${chainNames.join(', ')}` })
    return { chain: chain as ChainName, txHash: named[2]!.toLowerCase() as Hex }
  }
  const bare = text.match(TX_HASH)
  if (bare) return { chain: null, txHash: bare[1]!.toLowerCase() as Hex }
  throw new WalletError('INVALID_INPUT', "That isn't a link to a Safe proposal", {
    hint: 'Paste what the other signer sent: like base:0x…, an explorer link to the transaction, or its 0x hash.',
  })
}

export function formatRef(chain: ChainName, txHash: Hex): string {
  return `${chain}:${txHash}`
}

/** What to send the other signers: the link, the command that opens it, and the same transaction on the explorer. */
export type ShareLink = { ref: string; command: string; explorerUrl: string | null }

export function shareLink(chain: ChainName, txHash: Hex): ShareLink {
  const ref = formatRef(chain, txHash)
  return { ref, command: `ethnym safe approve ${ref}`, explorerUrl: explorerUrl(chains[chain].id, txHash) }
}

/**
 * The share link for a panel in the app: the link alone on its line, so it
 * doesn't wrap mid-copy where it fits. The app copies the command with a key.
 */
export function shareLinesShort(link: ShareLink): string[] {
  return ['Send this link to the other signers, any way you like:', `  ${link.ref}`, 'They open it with `ethnym safe approve`, or under Safe → Pending.']
}

/** The share link as lines for a person to read and copy. */
export function shareLines(link: ShareLink): string[] {
  return [
    'Send this to the other signers, any way you like:',
    `  ${link.command}`,
    ...(link.explorerUrl ? ['Or the explorer link, which ethnym also reads:', `  ${link.explorerUrl}`] : []),
  ]
}

// ── Reading a proposal ───────────────────────────────────────────────────────

type RawTransaction = { hash: Hex; from: Address; to: Address | null; input: Hex; blockNumber: Hex | null }

/** Networks to look on for a bare hash: those with saved Safes, then the default one, then the rest. */
async function searchOrder(): Promise<ChainName[]> {
  const saved = (await loadSafes()).flatMap((s) => Object.keys(s.networks))
  return [...new Set([...saved, await defaultChain(), ...chainNames])].filter((c): c is ChainName => (chainNames as string[]).includes(c))
}

async function findTransaction(ref: ProposalRef, rpcUrl?: string): Promise<{ network: Network; tx: RawTransaction }> {
  const order = ref.chain ? [ref.chain] : await searchOrder()
  for (const chain of order) {
    const network = await connect(chain, ref.chain ? rpcUrl : undefined)
    report(`Looking for the approval on ${chains[chain].name}…`)
    const tx = await rpc<RawTransaction | null>(() => network.client.request({ method: 'eth_getTransactionByHash', params: [ref.txHash] }))
    if (tx) return { network, tx }
  }
  throw new WalletError('NOT_FOUND', `No transaction ${ref.txHash} on ${order.map((c) => chains[c].name).join(', ')}`, {
    hint: 'Check the link. A transaction sent a moment ago can take a few seconds to show up.',
  })
}

export type ProposalStatus = 'waiting' | 'ready' | 'queued' | 'done'

/** A Safe transaction waiting for approvals, with what the chain says about it now. */
export type Proposal = {
  chain: ChainName
  network: Network
  safe: Address
  safeTxHash: Hex
  tx: SafeTx
  /** The approval it was read from: null for a proposal made here. */
  source: { txHash: Hex; from: Address; mined: boolean } | null
  /** The Safe now: owners, threshold, nonce, and anything to warn about. */
  state: SafeState
  /** Owners whose approval the Safe has recorded, in the Safe's order. */
  approvedBy: Address[]
  /** waiting: needs more approvals. ready: has enough, and can run now. queued: a lower nonce must run first. done: its nonce was used. */
  status: ProposalStatus
  /** The Safe transaction in words, as the agent shows it. */
  description: string[]
  /** What makes it unsafe to approve. ethnym refuses to approve these. */
  problems: string[]
  hint: Hint | undefined
}

/**
 * Finds a proposal from its link, reads the Safe transaction out of the
 * approval, checks it hashes to the approved hash and was proposed by one of
 * the Safe's signers, and reads who has approved it.
 */
export async function readProposal(input: string | ProposalRef, { rpcUrl }: { rpcUrl?: string | undefined } = {}): Promise<Proposal> {
  const ref = typeof input === 'string' ? parseRef(input) : input
  const { network, tx: raw } = await findTransaction(ref, rpcUrl)
  if (!raw.to) throw new WalletError('INVALID_INPUT', `${ref.txHash} created a contract; it isn't a Safe approval`)
  const safe = getAddress(raw.to)
  const approval = decodeApproval(network.chainId, safe, raw.input)
  if (!approval) {
    if (decodeExecTransaction(raw.input)) {
      throw new WalletError('SAFE_NONCE_USED', `${ref.txHash} executed a transaction of the Safe ${safe}: there's nothing left to approve`)
    }
    throw new WalletError('INVALID_INPUT', `${ref.txHash} isn't a Safe approval`, { hint: 'Ask for the link ethnym printed after the approval.' })
  }
  if (!approval.tx) {
    throw new WalletError('UNSAFE_TRANSACTION', `That approval of the Safe ${safe} doesn't carry the transaction it approves (${approval.safeTxHash}), so ethnym can't show what it does`, {
      hint: 'It may come from another app. Approve it only where its full transaction can be checked.',
    })
  }
  const proposal = await proposalFor(network, safe, approval.tx, { txHash: ref.txHash, from: getAddress(raw.from), mined: raw.blockNumber !== null })
  if (!proposal.state.owners.some((o) => isAddressEqual(o, raw.from))) {
    throw new WalletError('NOT_OWNER', `It was proposed by ${getAddress(raw.from)}, who isn't one of the Safe's signers`)
  }
  return proposal
}

/** A Safe transaction's status on a deployed Safe: the Safe's state and who has approved it. */
export async function proposalFor(network: Network, safe: Address, tx: SafeTx, source: Proposal['source'] = null): Promise<Proposal> {
  report('Reading the Safe and its approvals…')
  const state = await readSafeState(network, safe)
  if (!state.deployed) throw new WalletError('NOT_FOUND', `No Safe at ${safe} on ${chains[network.chain].name}`)
  if (!state.version) throw new WalletError('SAFE_UNSUPPORTED', `${safe} on ${chains[network.chain].name} isn't a Safe version ethnym supports (1.3.0 and later)`)
  const { safeTxHash } = safeTxHashes(safe, network.chainId, tx)
  const [approvals, hint] = await Promise.all([approvalsOf(network, safe, state.owners, safeTxHash), tokenHint(network, tx)])
  const { lines, problems } = await withClearSigning((clear) => describeSafeTx(network.chainId, safe, tx, hint, clear))
  return {
    chain: network.chain,
    network,
    safe,
    safeTxHash,
    tx,
    source,
    state,
    approvedBy: approvals,
    status: statusOf(tx, state, approvals),
    description: [...lines, ...state.warnings.map((w) => `Note: ${w}`)],
    problems,
    hint,
  }
}

function statusOf(tx: SafeTx, state: SafeState, approvedBy: Address[]): ProposalStatus {
  if (tx.nonce < state.nonce) return 'done'
  if (tx.nonce > state.nonce) return 'queued'
  return approvedBy.length >= state.threshold ? 'ready' : 'waiting'
}

async function approvalsOf(network: Network, safe: Address, owners: Address[], safeTxHash: Hex): Promise<Address[]> {
  const marks = await rpc(() =>
    Promise.all(owners.map((owner) => network.client.readContract({ address: safe, abi: safeAbi, functionName: 'approvedHashes', args: [owner, safeTxHash] }))),
  )
  return owners.filter((_, i) => marks[i] !== 0n)
}

/** A token transfer's symbol and decimals, read from the token, so amounts read as amounts. */
async function tokenHint(network: Network, tx: SafeTx): Promise<Hint | undefined> {
  if (tx.operation !== 0 || tx.data === '0x') return undefined
  try {
    const call = decodeFunctionData({ abi: erc20Abi, data: tx.data })
    if (call.functionName !== 'transfer') return undefined
  } catch {
    return undefined
  }
  try {
    const [symbol, decimals] = await Promise.all([
      network.client.readContract({ address: tx.to, abi: erc20Abi, functionName: 'symbol' }),
      network.client.readContract({ address: tx.to, abi: erc20Abi, functionName: 'decimals' }),
    ])
    return { symbol, decimals }
  } catch {
    return undefined
  }
}

/** "2 of 3 approvals", with who. */
export function approvalLines(proposal: Proposal, wallets: Wallet[] = []): string[] {
  const { state, approvedBy } = proposal
  const label = (owner: Address) => {
    const wallet = wallets.find((w) => isAddressEqual(w.address as Address, owner))
    return wallet ? `${walletLabel(wallet)}  ${owner}` : owner
  }
  return [
    `Approvals: ${approvedBy.length} of ${state.threshold} needed`,
    ...state.owners.map((o) => `  ${approvedBy.some((a) => isAddressEqual(a, o)) ? '[x]' : '[ ]'} ${label(o)}`),
  ]
}

export const STATUS_TEXT: Record<ProposalStatus, string> = {
  waiting: 'waiting for approvals',
  ready: 'approved, ready to run',
  queued: 'waiting for an earlier nonce',
  done: 'nonce used: it ran, or was replaced',
}

// ── Proposals remembered on this device ──────────────────────────────────────

export async function loadProposals(): Promise<SafeProposalRecord[]> {
  return readStore<SafeProposalRecord[]>('safe-proposals', [])
}

/** Saves a proposal, or adds to the one saved: approvals seen, and the execution. */
export async function rememberProposal(input: {
  chain: ChainName
  safe: Address
  tx: SafeTx
  approvals?: Hex[] | undefined
  executedTx?: Hex | undefined
}): Promise<SafeProposalRecord> {
  const chainId = chains[input.chain].id
  const safeTxHash = safeTxHashes(input.safe, chainId, input.tx).safeTxHash
  let saved: SafeProposalRecord | undefined
  await updateStore<SafeProposalRecord[]>('safe-proposals', [], (list) => {
    const existing = list.find((p) => p.chain === input.chain && p.safeTxHash.toLowerCase() === safeTxHash.toLowerCase())
    if (existing) {
      saved = {
        ...existing,
        approvals: [...new Set([...existing.approvals, ...(input.approvals ?? [])])],
        ...(input.executedTx ? { executedTx: input.executedTx } : {}),
      }
      return list.map((p) => (p === existing ? saved! : p))
    }
    saved = {
      id: crypto.randomUUID(),
      chain: input.chain,
      safe: getAddress(input.safe),
      safeTxHash,
      tx: safeTxToJson(input.tx),
      approvals: input.approvals ?? [],
      ...(input.executedTx ? { executedTx: input.executedTx } : {}),
      createdAt: Date.now(),
    }
    return [...list, saved]
  })
  return saved!
}

/** Forgets a proposal on this device. Approvals already on-chain stay there. */
export async function forgetProposal(id: string): Promise<void> {
  await updateStore<SafeProposalRecord[]>('safe-proposals', [], (list) => list.filter((p) => p.id !== id))
}

export type ProposalListing = { record: SafeProposalRecord; proposal: Proposal | null; share: ShareLink | null; error: string | null }

/**
 * Proposals saved here, with their status read from the chain. Ones whose
 * nonce was used are left out unless `all`.
 */
export async function listProposals({ safe, chain, all = false }: { safe?: Address | undefined; chain?: ChainName | undefined; all?: boolean } = {}): Promise<ProposalListing[]> {
  const records = (await loadProposals()).filter((r) => (!safe || isAddressEqual(r.safe as Address, safe)) && (!chain || r.chain === chain))
  const networks = new Map<string, Network>()
  const out: ProposalListing[] = []
  for (const record of records) {
    const share = record.approvals.length ? shareLink(record.chain as ChainName, record.approvals.at(-1) as Hex) : null
    try {
      const network = networks.get(record.chain) ?? (await connect(record.chain as ChainName))
      networks.set(record.chain, network)
      const proposal = await proposalFor(network, getAddress(record.safe), safeTxFromJson(record.tx))
      if (proposal.status === 'done' && !all) continue
      out.push({ record, proposal, share, error: null })
    } catch (error) {
      out.push({ record, proposal: null, share, error: (error as Error).message })
    }
  }
  return out
}

// ── Approving and executing ──────────────────────────────────────────────────

export type PreparedApproval = {
  proposal: Proposal
  /** approve: the signers here approve on-chain. execute: the approvals and the signers here reach the threshold, so this runs it. */
  mode: 'approve' | 'execute'
  /** Approve: one approval per signer here who hasn't approved, each sent and paid by that signer. */
  approvals: { wallet: Wallet; send: PreparedSend }[]
  /** Execute: who sends it (and pays), who signs here, and the owners counted from the chain. */
  execution: {
    executor: Wallet
    /** Signers here who sign off-chain (free) to make up the threshold. */
    signers: Wallet[]
    /** Owners counted from the chain: their approvals, and the executor when it's an owner. */
    approved: Address[]
    /** Null until the signers above have signed: the call depends on their signatures. */
    send: PreparedSend | null
  } | null
  /** Approvals it will have after this. */
  approvalsAfter: number
  speed: Speed
}

const same = (a: string, b: string) => isAddressEqual(a as Address, b as Address)

/**
 * Works out what this device does with a proposal: approve it on-chain with
 * each signer here who hasn't yet, or, when that would complete the
 * threshold, run it instead. Fees and balances are checked before anything is
 * signed. `executeOnly` never approves: for running a fully approved proposal
 * from any wallet, owner or not.
 */
export async function prepareApproval({
  proposal,
  wallets,
  locked = [],
  executor: chosen,
  speed = 'normal',
  executeOnly = false,
}: {
  proposal: Proposal
  wallets?: Wallet[] | undefined
  /** Signers' wallets left out of `wallets` because they're locked (readyToSign): named when nobody else here can sign. */
  locked?: Wallet[] | undefined
  executor?: Wallet | undefined
  speed?: Speed | undefined
  executeOnly?: boolean
}): Promise<PreparedApproval> {
  const { state, tx, safe, network } = proposal
  if (proposal.problems.length) throw new WalletError('UNSAFE_TRANSACTION', proposal.problems.join('; '))
  if (proposal.status === 'done') {
    throw new WalletError('SAFE_NONCE_USED', `Nonce ${tx.nonce} of the Safe was already used: this transaction ran, or another one replaced it`)
  }
  const all = (wallets ?? (await loadWallets())).filter((w) => !isPasskeyWallet(w))
  const selectedId = (await loadState()).activeWallet?.id
  const rank = (w: Wallet) => (chosen && same(w.address, chosen.address) ? 0 : w.id === selectedId ? 1 : 2)
  const isOwner = (w: Wallet) => state.owners.some((o) => same(o, w.address))
  const hasApproved = (w: Wallet) => proposal.approvedBy.some((o) => same(o, w.address))
  const mine = all.filter(isOwner).toSorted((a, b) => rank(a) - rank(b))
  const fresh = mine.filter((w) => !hasApproved(w))
  const base = { proposal, speed, approvals: [], execution: null }

  if (proposal.status !== 'queued') {
    // Who sends it: the chosen wallet, else a signer here who hasn't approved
    // (sending counts as their signature), else any signer here, else any wallet.
    const executor = chosen ?? fresh[0] ?? mine[0] ?? all.toSorted((a, b) => rank(a) - rank(b))[0]
    if (executor) {
      const counted = isOwner(executor) && !hasApproved(executor)
      const approved = [...proposal.approvedBy, ...(counted ? [getAddress(executor.address)] : [])]
      const need = Math.max(0, state.threshold - approved.length)
      const others = fresh.filter((w) => !same(w.address, executor.address))
      if (need <= others.length) {
        const signers = others.slice(0, need)
        const send = signers.length
          ? null
          : await prepareCall({ wallet: executor, chain: proposal.chain, network, call: execTransactionCall(safe, tx, await packSignatures(proposal.safeTxHash, [], approved)), speed })
        return { ...base, mode: 'execute', execution: { executor, signers, approved, send }, approvalsAfter: approved.length + signers.length }
      }
    }
  }
  if (executeOnly) {
    throw new WalletError(
      'SAFE_THRESHOLD_NOT_MET',
      proposal.status === 'queued'
        ? `It can't run yet: the Safe is at nonce ${state.nonce}, and this is nonce ${tx.nonce}`
        : `It has ${proposal.approvedBy.length} of the ${state.threshold} approvals it needs, and this device can add ${fresh.length}`,
      { hint: 'Send the link to the signers who still need to approve.' },
    )
  }
  if (!fresh.length) {
    if (mine.length) {
      throw new WalletError('DUPLICATE', `Every signer of this Safe on this device has approved it (${proposal.approvedBy.length} of ${state.threshold})`, {
        hint: proposal.status === 'queued' ? `It can run once nonce ${state.nonce} is used.` : 'Send the link to the signers who still need to approve.',
      })
    }
    const waiting = locked.filter((w) => isOwner(w) && !hasApproved(w))
    if (waiting.length) throw lockedSignersError(waiting)
    throw new WalletError('NOT_OWNER', "None of this Safe's signers are on this device", {
      hint: proposal.status === 'ready' ? 'It has every approval it needs: `ethnym safe execute` runs it from any wallet.' : 'Send the link to its signers.',
    })
  }
  const approvals: PreparedApproval['approvals'] = []
  for (const wallet of fresh) {
    approvals.push({ wallet, send: await prepareCall({ wallet, chain: proposal.chain, network, call: approvalCall(safe, network.chainId, tx), speed }) })
  }
  return { ...base, mode: 'approve', approvals, approvalsAfter: proposal.approvedBy.length + fresh.length }
}

export type ApprovalSent = { signer: Address; hash: Hex; explorerUrl: string | null }

export type ApprovalResult =
  | {
      mode: 'approve'
      safe: Address
      chain: ChainName
      safeTxHash: Hex
      approvals: ApprovalSent[]
      /** Approvals now, of `threshold`. */
      approvedBy: Address[]
      threshold: number
      share: ShareLink
    }
  | (SendResult & {
      mode: 'execute'
      safe: Address
      chain: ChainName
      safeTxHash: Hex
      /** Owners whose signatures it ran with: approvals on-chain, the executor, and signers here. */
      signers: Address[]
      executor: Address
    })

/** Sends the approvals, or signs and runs it. `passwords` holds typed passwords by wallet id. */
export async function executeApproval(
  prepared: PreparedApproval,
  { passwords = {}, ...signerOptions }: SignerOptions & { passwords?: Record<string, string> } = {},
  { wait = true }: { wait?: boolean } = {},
): Promise<ApprovalResult> {
  const { proposal } = prepared
  const { safe, network, tx, safeTxHash, chain } = proposal
  const hint = proposal.hint

  if (prepared.mode === 'approve') {
    const sent: ApprovalSent[] = []
    for (const { wallet, send } of prepared.approvals) {
      report(`Approving as ${walletLabel(wallet)}…`)
      const result = await executeSend(send, { ...signerOptions, password: passwords[wallet.id], hint }, { wait, record: false, log: false })
      sent.push({ signer: getAddress(wallet.address), hash: result.hash, explorerUrl: result.explorerUrl })
      await rememberProposal({ chain, safe, tx, approvals: [result.hash] })
      await addLog({
        action: 'safe.approve',
        text: `Approved nonce ${tx.nonce} of the Safe ${safe} on-chain, as ${walletLabel(wallet)}: ${safeTxSummary(proposal.description)}`,
        wallets: [wallet],
        chain,
        txHash: result.hash,
      })
    }
    const approvedBy = proposal.state.owners.filter((o) => proposal.approvedBy.some((a) => same(a, o)) || sent.some((s) => same(s.signer, o)))
    return {
      mode: 'approve',
      safe,
      chain,
      safeTxHash,
      approvals: sent,
      approvedBy,
      threshold: proposal.state.threshold,
      share: shareLink(chain, sent.at(-1)!.hash),
    }
  }

  const execution = prepared.execution!
  const accounts = new Map<string, Awaited<ReturnType<typeof walletSigner>>>()
  const signatures: OwnerSignature[] = []
  for (const wallet of execution.signers) {
    const account = await walletSigner(wallet, { ...signerOptions, password: passwords[wallet.id], hint })
    accounts.set(wallet.id, account)
    if (account.via === 'password') report(`Signing as ${walletLabel(wallet)}…`)
    signatures.push({ signer: getAddress(wallet.address), signature: await account.signTypedData(safeTxTypedData(safe, network.chainId, tx)) })
  }
  const send =
    execution.send ??
    (await prepareCall({
      wallet: execution.executor,
      chain,
      network,
      call: execTransactionCall(safe, tx, await packSignatures(safeTxHash, signatures, execution.approved)),
      speed: prepared.speed,
    }))
  const result = await executeSend(send, { ...signerOptions, password: passwords[execution.executor.id], hint }, { wait, record: false, log: false })
  if (result.status === 'success') {
    await rememberProposal({ chain, safe, tx, executedTx: result.hash })
    await recordSafeTransaction(network, safe, tx, hint, result.hash, send.transaction.maxFeePerGas ?? 0n)
  }
  await addLog({
    action: 'safe.execute',
    text: `Ran nonce ${tx.nonce} of the Safe ${safe}, paid by ${walletLabel(execution.executor)}: ${safeTxSummary(proposal.description)}${result.status === null ? ' (not waited for)' : ''}`,
    wallets: [execution.executor, ...execution.signers],
    chain,
    txHash: result.hash,
  })
  return {
    ...result,
    mode: 'execute',
    safe,
    chain,
    safeTxHash,
    signers: [...execution.approved, ...signatures.map((s) => s.signer)],
    executor: getAddress(execution.executor.address),
  }
}

/**
 * A Safe transaction in a few words, from its description: "Send 0.1 ETH to
 * 0x…", "Token transfer: 25 USDC to 0x…", "Rejection".
 */
export function safeTxSummary(description: string[]): string {
  const i = description.findIndex((l) => /^(Send|Token transfer|NFT transfer|Rejection|Contract call|Delegatecall|A batch)/.test(l))
  if (i < 0) return 'a Safe transaction'
  const line = description[i]!
  if (line.startsWith('Rejection')) return 'Rejection (uses up the nonce)'
  const to = description[i + 1]?.startsWith('To: ') ? ` to ${description[i + 1]!.slice(4)}` : ''
  return `${line.replace(/ \(decimals as reported by the caller\)/, '')}${to}`
}

/** Adds a Safe transaction that ran to the transaction history, from the Safe, when it's a send. */
async function recordSafeTransaction(network: Network, safe: Address, tx: SafeTx, hint: Hint | undefined, hash: Hex, gasPrice: bigint) {
  if (tx.operation !== 0 || isRejection(safe, tx)) return
  const common = { txHash: hash, from: safe, chainId: network.chainId, gasPrice: gasPrice.toString() }
  // A native send's data is its message, if it has one.
  const message = tx.data === '0x' ? undefined : decodeMessage(tx.data)
  if (tx.data === '0x' || message !== undefined) {
    await recordTransaction({ ...common, to: tx.to, type: 'native', nativeValue: tx.value.toString(), ...(message !== undefined ? { message } : {}) })
    return
  }
  try {
    const call = decodeFunctionData({ abi: erc20Abi, data: tx.data })
    if (call.functionName === 'transfer' && hint?.symbol && hint.decimals !== undefined) {
      await recordTransaction({
        ...common,
        to: getAddress(call.args[0]),
        type: 'erc20',
        tokenValue: call.args[1].toString(),
        tokenAddress: tx.to,
        tokenSymbol: hint.symbol,
        tokenDecimals: hint.decimals,
      })
      return
    }
  } catch {}
  try {
    const call = decodeFunctionData({ abi: erc721Abi, data: tx.data })
    if (call.functionName === 'safeTransferFrom' || call.functionName === 'transferFrom') {
      await recordTransaction({ ...common, to: getAddress(call.args[1]), type: 'erc721', tokenAddress: tx.to, nftId: call.args[2].toString() })
    }
  } catch {}
}

// ── Rejecting ────────────────────────────────────────────────────────────────

/**
 * Safe{Wallet}'s on-chain rejection of a proposal: an empty transaction from
 * the Safe to itself at the same nonce. Once it runs, the nonce is used and the
 * proposal can never run. It needs the threshold like any other transaction.
 */
export async function rejectionFor(proposal: Proposal): Promise<Proposal> {
  return proposalFor(proposal.network, proposal.safe, plainSafeTx({ to: proposal.safe, value: 0n }, proposal.tx.nonce))
}

// ── Words for a review ───────────────────────────────────────────────────────

/** A prepared transaction's most it can cost in fees, as "0.0002 ETH". */
export function maxFeeText(send: PreparedSend): string {
  return `${formatUnits(send.transaction.gas * (send.transaction.maxFeePerGas ?? 0n), 18)} ${chains[send.chain].nativeCurrency.symbol}`
}

/** What approving does, for a person to confirm: who approves and pays, or who runs it. */
export function approvalReviewLines(prepared: PreparedApproval): string[] {
  const { threshold } = prepared.proposal.state
  if (prepared.mode === 'approve') {
    return [
      ...prepared.approvals.map((a) => `${walletLabel(a.wallet)} approves it on-chain, paying up to ${maxFeeText(a.send)}`),
      `Approvals after this: ${prepared.approvalsAfter} of ${threshold}. An approval can't be withdrawn.`,
    ]
  }
  const { executor, signers, send } = prepared.execution!
  return [
    `With this device it has ${prepared.approvalsAfter} of ${threshold} approvals, so this runs it.`,
    ...(signers.length ? [`Signed here by: ${signers.map((w) => walletLabel(w)).join(', ')}`] : []),
    `Sent by: ${walletLabel(executor)}  ${executor.address}, paying ${send ? `up to ${maxFeeText(send)}` : 'the network fee'}`,
  ]
}
