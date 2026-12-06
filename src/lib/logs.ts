import { getAddress, isAddress } from 'viem'
import type { Wallet } from '@/types/wallet'
import type { Settings } from './settings-store'
import { database, readStore, transact } from './store'
import { isSavedAddress } from './wallet-table'
import { hasPassphrase, isShamirWallet } from './wallet-meta'

// The logs: what was done with ethnym on this device, to look back on.
// They're off until turned on (`ethnym settings logs on`), stay on this device
// unless a backup takes it along, and is kept in the database's logs
// table, one row per entry (activity.jsonl before the database).
//
// It never holds a secret: no passwords, keys or phrases, and RPCs by host only
// (their paths often carry an API key). It never mentions a hidden or Shamir
// wallet either: an entry that involves one is dropped, so nothing on the device
// shows those wallets exist.
//
// Sent transactions are also kept in the transactions table (transactions.ts,
// `ethnym transactions`); the logs (`ethnym logs`) are the CLI's own and have more in them.

/** Where an action came from. */
export type LogSource = 'cli' | 'mcp' | 'app' | 'menu' | 'agent'

/** What was done. Agents read these, so keep them stable: add new ones, don't rename. */
export const LOG_ACTIONS = [
  'wallet.create',
  'update',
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
  'logs.on',
  'logs.off',
  'logs.clear',
  'delegation.set',
  'delegation.remove',
  'send.speed-up',
  'send.cancel',
  'send.replace',
  'rpc.sign-in',
  'rpc.sign-out',
  'rpc.new-key',
  'rpc.pay',
] as const

export type LogAction = (typeof LOG_ACTIONS)[number]

export type LogEntry = {
  /** ISO time. */
  time: string
  action: LogAction
  /** What happened, in words, with full addresses. */
  text: string
  via: LogSource
  /** This device's wallets it involved, by address. */
  wallets?: string[]
  /** The chain, by its ethnym name ("base"), when it happened on one. */
  chain?: string
  txHash?: string
}

let source: LogSource = 'cli'

/** Says where this process's actions come from: the app, the menus, MCP or the agent. The CLI is the default. */
export function setLogSource(next: LogSource): void {
  source = next
}

export async function logsOn(): Promise<boolean> {
  return (await readStore<Partial<Settings>>('settings', {})).logs === true
}

function isSessionWallet(wallet: Wallet): boolean {
  return hasPassphrase(wallet) || isShamirWallet(wallet)
}

/**
 * Adds an entry when logs are on. `wallets` are the wallets of this device it
 * involves: wallet records, or addresses that must be saved wallets. If one is
 * a hidden or Shamir wallet, or an address that isn't saved here (which is how
 * a hidden wallet's looks), nothing is written.
 *
 * Logging never fails the action it records: by the time it's logged, the
 * action has happened (a transaction may be on-chain), so a log that can't be
 * written is skipped rather than reported as the action failing.
 */
export async function addLog(entry: {
  action: LogAction
  text: string
  wallets?: (Wallet | string)[]
  chain?: string | undefined
  txHash?: string | undefined
  /** Where it came from, when not this process's source: the agent passes 'agent'. */
  via?: LogSource
}): Promise<void> {
  try {
    if (!(await logsOn())) return
    const involved = entry.wallets ?? []
    if (involved.some((w) => typeof w !== 'string' && isSessionWallet(w))) return
    const addresses = involved.map((w) => (typeof w === 'string' ? w : w.address)).filter((a) => isAddress(a, { strict: false }))
    const bare = involved.filter((w): w is string => typeof w === 'string')
    if (bare.length) {
      if (bare.some((a) => !isSavedAddress(a))) return
    }
    const line: LogEntry = {
      time: new Date().toISOString(),
      action: entry.action,
      text: entry.text,
      via: entry.via ?? source,
      ...(addresses.length ? { wallets: [...new Set(addresses.map((a) => getAddress(a)))] } : {}),
      ...(entry.chain ? { chain: entry.chain } : {}),
      ...(entry.txHash ? { txHash: entry.txHash } : {}),
    }
    database().query('INSERT INTO logs (time, entry) VALUES (?, ?)').run(line.time, JSON.stringify(line))
  } catch {
    // See above: the action already happened.
  }
}

/** The log, newest first; only entries involving `wallet` when given. */
export async function loadLogs({ wallet, limit }: { wallet?: string | undefined; limit?: number | undefined } = {}): Promise<LogEntry[]> {
  const where = wallet ? "WHERE EXISTS (SELECT 1 FROM json_each(entry, '$.wallets') WHERE lower(value) = lower(?))" : ''
  const rows = database()
    .query(`SELECT entry FROM logs ${where} ORDER BY time DESC, id DESC ${limit === undefined ? '' : 'LIMIT ?'}`)
    .all(...[wallet, limit].filter((v) => v !== undefined)) as { entry: string }[]
  return rows.map((r) => JSON.parse(r.entry) as LogEntry)
}

/** Every entry, oldest first, for backups. */
export function exportLogs(): LogEntry[] {
  return (database().query('SELECT entry FROM logs ORDER BY time, id').all() as { entry: string }[]).map((r) => JSON.parse(r.entry) as LogEntry)
}

/** Adds a backup's entries that aren't here yet (same time, action and text), in time order. */
export function mergeLogs(entries: LogEntry[]): { added: number; skipped: number } {
  return transact(() => {
    const db = database()
    const key = (e: LogEntry) => `${e.time}|${e.action}|${e.text}`
    const seen = new Set(exportLogs().map(key))
    const fresh: LogEntry[] = []
    for (const e of entries) {
      if (typeof e?.time !== 'string' || typeof e.text !== 'string' || seen.has(key(e))) continue
      seen.add(key(e))
      fresh.push(e)
    }
    fresh.sort((a, b) => a.time.localeCompare(b.time))
    for (const e of fresh) db.query('INSERT INTO logs (time, entry) VALUES (?, ?)').run(e.time, JSON.stringify(e))
    return { added: fresh.length, skipped: entries.length - fresh.length }
  })
}

/** Deletes the logs. When they're on, they start again with a note that they were cleared. Returns how many entries went. */
export async function clearLogs(): Promise<number> {
  const { changes: count } = database().query('DELETE FROM logs').run()
  await addLog({ action: 'logs.clear', text: `Cleared the logs (${count} ${count === 1 ? 'entry' : 'entries'})` })
  return count
}

/** A number in two digits: 07. */
function pad(n: number): string {
  return String(n).padStart(2, '0')
}

/** An entry in one line, for lists: "2026-12-05 11:02  Sent 0.1 ETH to 0x…". Local time. */
export function logLine(entry: LogEntry): string {
  const d = new Date(entry.time)
  const when = Number.isNaN(d.getTime()) ? entry.time : `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`
  return `${when}  ${entry.text}`
}
