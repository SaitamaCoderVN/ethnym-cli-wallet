import type { Address } from 'viem'
import { type Network, rpc } from './network'
import { report } from './progress'
import { readDoc, transact, writeDoc } from './store'

// Nonces this device took for transactions it's signing or has just sent,
// which the network may not count yet. The app, the CLI and the agent can send
// from one account at once, and each reads the account's next nonce from the
// network: two sends a moment apart took the same one, and the second replaced
// the first or was refused. A transaction on the sender's next nonce takes it
// here just before it's signed, and gives it back if it isn't sent.

/** How long a nonce stays taken while its process signs: an agent's confirmation, say. */
const SIGNING_MS = 10 * 60_000
/** How long a sent transaction's nonce stays taken: until every node behind a load-balanced RPC counts it. */
const SENT_MS = 60_000

type Hold = { nonce: number; pid: number; at: number; sent?: boolean }
type Holds = Record<string, Hold[]>

const keyOf = (chainId: number, sender: Address) => `${chainId}:${sender.toLowerCase()}`

/** Whether a process is still running: one that ended without sending leaves no gap. */
function running(pid: number): boolean {
  if (pid === process.pid) return true
  try {
    process.kill(pid, 0)
    return true
  } catch (error) {
    // It runs, as another user.
    return error instanceof Error && 'code' in error && error.code === 'EPERM'
  }
}

function held(hold: Hold, next: number, now: number): boolean {
  if (hold.nonce < next) return false
  return hold.sent ? now - hold.at < SENT_MS : now - hold.at < SIGNING_MS && running(hold.pid)
}

/** Holds without the ones that ran out, for every sender. */
function expired(holds: Holds, now: number): Holds {
  const kept = Object.entries(holds).map(([key, list]) => [key, list.filter((h) => now - h.at < (h.sent ? SENT_MS : SIGNING_MS))] as const)
  return Object.fromEntries(kept.filter(([, list]) => list.length))
}

/**
 * The nonce for `sender`'s next transaction: `next`, the network's count, or
 * the first after it that no other transaction here holds. It's held until
 * `sentNonce` or `releaseNonce`. Synchronous, in one store transaction.
 */
export function takeNonce(chainId: number, sender: Address, next: number, now = Date.now()): number {
  const key = keyOf(chainId, sender)
  return transact(() => {
    const holds = expired(readDoc<Holds>('nonces', {}), now)
    const live = (holds[key] ?? []).filter((h) => held(h, next, now))
    let nonce = next
    while (live.some((h) => h.nonce === nonce)) nonce++
    holds[key] = [...live, { nonce, pid: process.pid, at: now }]
    writeDoc('nonces', holds)
    return nonce
  })
}

/** The transaction with the nonce `takeNonce` gives, from the network's count read now. */
export async function takeNextNonce<T extends { chainId: number; nonce: number }>(network: Network, sender: Address, transaction: T): Promise<T> {
  report('Reading the nonce…')
  const next = await rpc(() => network.client.getTransactionCount({ address: sender, blockTag: 'pending' }))
  return { ...transaction, nonce: takeNonce(transaction.chainId, sender, next) }
}

/** The transaction with this nonce was sent: it stays held until the network counts it. */
export function sentNonce(chainId: number, sender: Address, nonce: number, now = Date.now()): void {
  update(chainId, sender, (holds) => holds.map((h) => (h.nonce === nonce && h.pid === process.pid ? { ...h, sent: true, at: now } : h)))
}

/** The transaction with this nonce wasn't sent: another can take it. */
export function releaseNonce(chainId: number, sender: Address, nonce: number): void {
  update(chainId, sender, (holds) => holds.filter((h) => !(h.nonce === nonce && h.pid === process.pid)))
}

function update(chainId: number, sender: Address, change: (holds: Hold[]) => Hold[]): void {
  const key = keyOf(chainId, sender)
  transact(() => {
    const holds = readDoc<Holds>('nonces', {})
    writeDoc('nonces', { ...holds, [key]: change(holds[key] ?? []) })
  })
}
