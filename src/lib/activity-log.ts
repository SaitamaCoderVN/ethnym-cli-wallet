import { getAddress, isAddress } from 'viem'
import type { Wallet } from '@/types/wallet'
import type { Settings } from './settings-store'
import { appendStoreLine, readStore, readStoreLines, removeStore } from './store'
import { hasPassphrase, isShamirWallet } from './wallet-meta'

// The activity log: what was done with ethnym on this device, to look back on.
// It's off until turned on (`ethnym settings log on`), stays on this device
// (device backups leave it out), and is kept in activity.jsonl, one entry per
// line, appended so the app, the CLI and the agent can all write at once.
//
// It never holds a secret: no passwords, keys or phrases, and RPCs by host only
// (their paths often carry an API key). It never mentions a hidden or Shamir
// wallet either: an entry that involves one is dropped, so nothing on the device
// shows those wallets exist.
//
// Sent transactions are also kept in transactions-history.json (transactions.ts,
// `ethnym transactions`); this log (`ethnym log`) is the CLI's own and has more in it.

/** Where an action came from. */
export type ActivitySource = 'cli' | 'mcp' | 'app' | 'menu' | 'agent'

/** What was done. Agents read these, so keep them stable: add new ones, don't rename. */
export const ACTIVITY_ACTIONS = [
  'wallet.create',
  'wallet.import',
  'wallet.add-account',
  'wallet.delete',
  'wallet.reveal-secret',
  'send',
  'sign',
  'broadcast',
  'safe.create',
  'safe.import',
  'safe.remove',
  'safe.deploy',
  'safe.send',
  'safe.approve',
  'safe.execute',
  'backup.create',
  'backup.restore',
  'contact.add',
  'contact.remove',
  'token.add',
  'token.remove',
  'nft.add',
  'nft.remove',
  'settings.change',
  'touchid.link',
  'touchid.unlink',
  'ssh.link',
  'ssh.unlink',
  'agent.unlock',
  'agent.lock',
  'log.on',
  'log.off',
  'log.clear',
] as const

export type ActivityAction = (typeof ACTIVITY_ACTIONS)[number]

export type ActivityEntry = {
  /** ISO time. */
  time: string
  action: ActivityAction
  /** What happened, in words, with full addresses. */
  text: string
  via: ActivitySource
  /** This device's wallets it involved, by address. */
  wallets?: string[]
  /** The chain, by its ethnym name ("base"), when it happened on one. */
  chain?: string
  txHash?: string
}

let source: ActivitySource = 'cli'

/** Says where this process's actions come from: the app, the menus, MCP or the agent. The CLI is the default. */
export function setActivitySource(next: ActivitySource): void {
  source = next
}

export async function activityLogOn(): Promise<boolean> {
  return (await readStore<Partial<Settings>>('settings.json', {})).activityLog === true
}

function isSessionWallet(wallet: Wallet): boolean {
  return hasPassphrase(wallet) || isShamirWallet(wallet)
}

/**
 * Adds an entry when the log is on. `wallets` are the wallets of this device it
 * involves: wallet records, or addresses that must be saved wallets. If one is
 * a hidden or Shamir wallet, or an address that isn't saved here (which is how
 * a hidden wallet's looks), nothing is written.
 *
 * Logging never fails the action it records: by the time it's logged, the
 * action has happened (a transaction may be on-chain), so a log that can't be
 * written is skipped rather than reported as the action failing.
 */
export async function logActivity(entry: {
  action: ActivityAction
  text: string
  wallets?: (Wallet | string)[]
  chain?: string | undefined
  txHash?: string | undefined
  /** Where it came from, when not this process's source: the agent passes 'agent'. */
  via?: ActivitySource
}): Promise<void> {
  try {
    if (!(await activityLogOn())) return
    const involved = entry.wallets ?? []
    if (involved.some((w) => typeof w !== 'string' && isSessionWallet(w))) return
    const addresses = involved.map((w) => (typeof w === 'string' ? w : w.address)).filter((a) => isAddress(a, { strict: false }))
    const bare = involved.filter((w): w is string => typeof w === 'string')
    if (bare.length) {
      const saved = new Set((await readStore<Wallet[]>('wallets.json', [])).map((w) => w.address.toLowerCase()))
      if (bare.some((a) => !saved.has(a.toLowerCase()))) return
    }
    const line: ActivityEntry = {
      time: new Date().toISOString(),
      action: entry.action,
      text: entry.text,
      via: entry.via ?? source,
      ...(addresses.length ? { wallets: [...new Set(addresses.map((a) => getAddress(a)))] } : {}),
      ...(entry.chain ? { chain: entry.chain } : {}),
      ...(entry.txHash ? { txHash: entry.txHash } : {}),
    }
    await appendStoreLine('activity.jsonl', JSON.stringify(line))
  } catch {
    // See above: the action already happened.
  }
}

/**
 * The log, newest first. Lines that aren't entries (a line cut short by a
 * crash, say) are skipped, so one bad line never hides the rest.
 */
export async function loadActivityLog({ wallet, limit }: { wallet?: string | undefined; limit?: number | undefined } = {}): Promise<ActivityEntry[]> {
  const entries: ActivityEntry[] = []
  for (const line of await readStoreLines('activity.jsonl')) {
    try {
      const entry = JSON.parse(line) as ActivityEntry
      if (typeof entry.time === 'string' && typeof entry.action === 'string' && typeof entry.text === 'string') entries.push(entry)
    } catch {}
  }
  const matching = wallet ? entries.filter((e) => e.wallets?.some((a) => a.toLowerCase() === wallet.toLowerCase())) : entries
  const newest = matching.reverse()
  return limit === undefined ? newest : newest.slice(0, limit)
}

/** Deletes the log. When it's on, it starts again with a note that it was cleared. Returns how many entries went. */
export async function clearActivityLog(): Promise<number> {
  const count = (await loadActivityLog()).length
  await removeStore('activity.jsonl')
  await logActivity({ action: 'log.clear', text: `Cleared the activity log (${count} ${count === 1 ? 'entry' : 'entries'})` })
  return count
}

/** An entry in one line, for lists: "2026-12-05 11:02  Sent 0.1 ETH to 0x…". Local time. */
export function activityLine(entry: ActivityEntry): string {
  const d = new Date(entry.time)
  const pad = (n: number) => String(n).padStart(2, '0')
  const when = Number.isNaN(d.getTime()) ? entry.time : `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`
  return `${when}  ${entry.text}`
}
