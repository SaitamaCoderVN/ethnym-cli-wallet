import { Database } from 'bun:sqlite'
import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { WalletError } from './errors'

/**
 * Where ethnym keeps its data: $ETHNYM_HOME, or ~/.ethnym. Everything is in one
 * SQLite database there, ethnym.db, readable only by the user (it holds the
 * wallets' encrypted keys):
 *
 *   wallets       saved wallets, one row each: the web wallet's record (its
 *                 "wallets" list), whole, by address and id (wallet-table.ts)
 *   documents     the web wallet's other localStorage keys, one JSON document
 *                 each, the same JSON: state, address-book, custom-tokens,
 *                 custom-nfts, settings; and the CLI's own: safes,
 *                 safe-proposals, ssh-links, touchid-links
 *   transactions  transactions sent from here: the web wallet's IndexedDB
 *                 activity table (transactions.ts)
 *   logs          what was done here, when logs are on (logs.ts)
 *
 * Every read-then-write runs in one transaction (`transact`, `updateStore`), so
 * the app, the CLI and the agent can write at once without losing a change.
 * Before the database these were JSON files; the first run imports them and
 * moves them to pre-sqlite/. Backups (backup.ts) export it all as JSON.
 */
export function ethnymHome(): string {
  return process.env.ETHNYM_HOME || join(homedir(), '.ethnym')
}

export type StoreDoc =
  | 'state'
  | 'address-book'
  | 'custom-tokens'
  | 'custom-nfts'
  | 'settings'
  | 'ssh-links'
  | 'touchid-links'
  | 'safes'
  | 'safe-proposals'

const DOCS: readonly StoreDoc[] = ['state', 'address-book', 'custom-tokens', 'custom-nfts', 'settings', 'ssh-links', 'touchid-links', 'safes', 'safe-proposals']

export const DATABASE_FILE = 'ethnym.db'

/** Creates the folder if needed. Only the user can read it: it holds encrypted keys. */
export async function ensureHome(): Promise<string> {
  return ensureHomeSync()
}

function ensureHomeSync(): string {
  const home = ethnymHome()
  mkdirSync(home, { recursive: true, mode: 0o700 })
  // mkdir leaves an existing folder's mode alone.
  if (process.platform !== 'win32') chmodSync(home, 0o700)
  return home
}

// ── The database ─────────────────────────────────────────────────────────────

const SCHEMA = `
  CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
  CREATE TABLE IF NOT EXISTS documents (key TEXT PRIMARY KEY, value TEXT NOT NULL);
  CREATE TABLE IF NOT EXISTS wallets (
    position INTEGER PRIMARY KEY,
    id TEXT NOT NULL,
    address TEXT NOT NULL,
    record TEXT NOT NULL
  );
  CREATE INDEX IF NOT EXISTS wallets_by_address ON wallets (address);
  CREATE INDEX IF NOT EXISTS wallets_by_id ON wallets (id);
  CREATE TABLE IF NOT EXISTS transactions (
    id INTEGER PRIMARY KEY,
    chain_id INTEGER NOT NULL,
    tx_hash TEXT NOT NULL,
    from_address TEXT NOT NULL,
    timestamp INTEGER NOT NULL,
    record TEXT NOT NULL,
    UNIQUE (chain_id, tx_hash)
  );
  CREATE INDEX IF NOT EXISTS transactions_by_sender ON transactions (from_address, timestamp);
  CREATE TABLE IF NOT EXISTS logs (id INTEGER PRIMARY KEY, time TEXT NOT NULL, entry TEXT NOT NULL);
  CREATE INDEX IF NOT EXISTS logs_by_time ON logs (time);
`

const SCHEMA_VERSION = '1'

let open: { path: string; db: Database } | undefined

/**
 * This home's database, opened (and created, and the old JSON files imported)
 * on first use. One stays open per process; tests switch homes, which closes
 * the previous one.
 */
export function database(): Database {
  const path = join(ethnymHome(), DATABASE_FILE)
  if (open?.path === path) return open.db
  open?.db.close()
  open = undefined
  const db = openDatabase(path)
  open = { path, db }
  return db
}

/** Closes the database, if open. For tests and for moving the file. */
export function closeDatabase(): void {
  open?.db.close()
  open = undefined
}

function openDatabase(path: string): Database {
  const home = ensureHomeSync()
  let db: Database | undefined
  try {
    db = new Database(path, { create: true, strict: true })
    // Before anything is written, so the -wal and -shm files SQLite makes take the same mode.
    if (process.platform !== 'win32') chmodSync(path, 0o600)
    db.exec('PRAGMA busy_timeout = 10000')
    // WAL lets the app read while the CLI writes. The mode is kept in the file, but
    // switching to it needs the database to itself, and SQLite doesn't wait for that:
    // processes opening a new database at once retry for a moment.
    retryWhileBusy(() => db!.exec('PRAGMA journal_mode = WAL'))
    // Every commit reaches the disk before it returns: these are wallets.
    db.exec('PRAGMA synchronous = FULL')
    const imported = setUp(db, home)
    if (imported.length) moveImportedFiles(home, imported)
    return db
  } catch (error) {
    db?.close()
    if (error instanceof WalletError) throw error
    throw new WalletError('STORAGE_ERROR', `${path} can't be opened: ${error instanceof Error ? error.message : String(error)}`, {
      hint: "ethnym never replaces a database it can't read. Move it aside and restore a backup, or check the disk.",
    })
  }
}

function retryWhileBusy(run: () => void): void {
  for (let attempt = 0; ; attempt++) {
    try {
      return run()
    } catch (error) {
      if ((error as { code?: string }).code !== 'SQLITE_BUSY' || attempt >= 500) throw error
      Bun.sleepSync(10)
    }
  }
}

/** Creates the tables, and imports the old JSON files into a new database. Returns the files it imported. */
function setUp(db: Database, home: string): string[] {
  return db
    .transaction(() => {
      db.exec(SCHEMA)
      if (db.query("SELECT value FROM meta WHERE key = 'schema'").get()) return []
      const imported = importJsonFiles(db, home)
      db.query("INSERT INTO meta (key, value) VALUES ('schema', ?)").run(SCHEMA_VERSION)
      if (imported.length) db.query("INSERT INTO meta (key, value) VALUES ('imported-json', ?)").run(new Date().toISOString())
      return imported
    })
    .immediate()
}

// ── The JSON files from before the database ─────────────────────────────────

function readJsonFile(home: string, file: string): unknown {
  const path = join(home, file)
  if (!existsSync(path)) return undefined
  const text = readFileSync(path, 'utf8')
  try {
    return JSON.parse(text)
  } catch {
    throw new WalletError('STORAGE_ERROR', `${path} isn't valid JSON, so ethnym can't move it into ${DATABASE_FILE}`, {
      hint: 'Fix or move the file. Nothing was changed.',
    })
  }
}

/** Imports what the JSON files held. Throws, changing nothing, if one can't be read. */
function importJsonFiles(db: Database, home: string): string[] {
  const imported: string[] = []
  const wallets = readJsonFile(home, 'wallets.json')
  if (wallets !== undefined) {
    if (!Array.isArray(wallets)) throw new WalletError('STORAGE_ERROR', `${join(home, 'wallets.json')} should hold a list of wallets`, { hint: 'Fix or move the file. Nothing was changed.' })
    for (const record of wallets) insertWalletRow(db, record)
    imported.push('wallets.json')
  }
  for (const doc of DOCS) {
    let value = readJsonFile(home, `${doc}.json`)
    if (value === undefined) continue
    // The switch for logs was called activityLog.
    if (doc === 'settings' && value && typeof value === 'object' && 'activityLog' in value) {
      const { activityLog, ...rest } = value as Record<string, unknown>
      value = { ...rest, logs: activityLog }
    }
    db.query('INSERT INTO documents (key, value) VALUES (?, ?)').run(doc, JSON.stringify(value))
    imported.push(`${doc}.json`)
  }
  // Sent transactions: transactions-history.json, or activity.json before it was renamed.
  for (const file of ['transactions-history.json', 'activity.json']) {
    const records = readJsonFile(home, file)
    if (records === undefined) continue
    if (!Array.isArray(records)) throw new WalletError('STORAGE_ERROR', `${join(home, file)} should hold a list of transactions`, { hint: 'Fix or move the file.' })
    for (const record of records) insertTransactionRow(db, record)
    imported.push(file)
  }
  const log = join(home, 'activity.jsonl')
  if (existsSync(log)) {
    for (const line of readFileSync(log, 'utf8').split('\n')) {
      try {
        const entry = JSON.parse(line) as { time?: unknown; action?: unknown }
        if (typeof entry.time !== 'string') continue
        // Its switch's actions were log.on, log.off and log.clear.
        if (typeof entry.action === 'string' && entry.action.startsWith('log.')) entry.action = `logs.${entry.action.slice(4)}`
        db.query('INSERT INTO logs (time, entry) VALUES (?, ?)').run(entry.time, JSON.stringify(entry))
      } catch {}
    }
    imported.push('activity.jsonl')
  }
  return imported
}

/**
 * Moves imported files to pre-sqlite/, so nothing reads them by mistake. They're
 * kept, not deleted: wallets.json has the wallets' (encrypted) keys.
 */
function moveImportedFiles(home: string, files: string[]): void {
  const dir = join(home, 'pre-sqlite')
  mkdirSync(dir, { recursive: true, mode: 0o700 })
  for (const file of files) {
    try {
      renameSync(join(home, file), join(dir, existsSync(join(dir, file)) ? `${file}.${Date.now()}` : file))
    } catch {
      // Imported already; a file left behind is only a stale copy.
    }
  }
}

/**
 * Adds a saved wallet: the web wallet's record, kept whole (unknown fields too),
 * after the others. Doesn't check for duplicates; wallets.ts does. Throws for a
 * record without an address, so a wallet is never dropped quietly.
 */
export function insertWalletRow(db: Database, record: unknown): void {
  const r = record as { id?: unknown; address?: unknown }
  if (typeof r?.address !== 'string') {
    throw new WalletError('STORAGE_ERROR', 'A wallet record has no address', { hint: 'Nothing was changed. Check the wallet list it came from.' })
  }
  db.query('INSERT INTO wallets (id, address, record) VALUES (?, ?, ?)').run(typeof r.id === 'string' ? r.id.toLowerCase() : '', r.address.toLowerCase(), JSON.stringify(record))
}

/** Adds a sent transaction, the web wallet's activity record. False when it's there already (same chain and hash). */
export function insertTransactionRow(db: Database, record: unknown): boolean {
  const r = record as { txHash?: unknown; chainId?: unknown; from?: unknown; timestamp?: unknown }
  if (typeof r?.txHash !== 'string' || typeof r.chainId !== 'number' || typeof r.from !== 'string') return false
  const { changes } = db
    .query('INSERT OR IGNORE INTO transactions (chain_id, tx_hash, from_address, timestamp, record) VALUES (?, ?, ?, ?, ?)')
    .run(r.chainId, r.txHash.toLowerCase(), r.from.toLowerCase(), typeof r.timestamp === 'number' ? r.timestamp : Date.now(), JSON.stringify(record))
  return changes > 0
}

// ── Documents ────────────────────────────────────────────────────────────────

/**
 * Runs `fn` in one transaction that holds the database for writing, so what it
 * reads can't change before it writes. Inside another transaction, it's part of
 * that one. `fn` must be synchronous: do network calls and key derivation first.
 */
export function transact<T>(fn: () => T): T {
  const db = database()
  const run = () => {
    const result = fn()
    if (result && typeof (result as { then?: unknown }).then === 'function') throw new Error('transact() needs a synchronous function')
    return result
  }
  return db.inTransaction ? run() : retryBusy(() => db.transaction(run).immediate())
}

/** A transaction that couldn't get the database in time: tell the caller to try again. */
function retryBusy<T>(run: () => T): T {
  try {
    return run()
  } catch (error) {
    if ((error as { code?: string }).code !== 'SQLITE_BUSY') throw error
    throw new WalletError('STORAGE_ERROR', 'Another ethnym is busy writing to the database', { retryable: true, hint: 'Try again in a moment.' })
  }
}

/** A document, or `fallback` when there's none. */
export function readDoc<T>(doc: StoreDoc, fallback: T): T {
  const row = database().query('SELECT value FROM documents WHERE key = ?').get(doc) as { value: string } | null
  return row ? (JSON.parse(row.value) as T) : fallback
}

export function writeDoc(doc: StoreDoc, value: unknown): void {
  retryBusy(() =>
    database().query('INSERT INTO documents (key, value) VALUES (?, ?) ON CONFLICT (key) DO UPDATE SET value = excluded.value').run(doc, JSON.stringify(value)),
  )
}

export async function readStore<T>(doc: StoreDoc, fallback: T): Promise<T> {
  return readDoc(doc, fallback)
}

export async function writeStore(doc: StoreDoc, value: unknown): Promise<void> {
  writeDoc(doc, value)
}

/** Reads a document, changes it with `update` (synchronous) and writes it back, in one transaction. */
export async function updateStore<T>(doc: StoreDoc, fallback: T, update: (value: T) => T): Promise<T> {
  return transact(() => {
    const next = update(readDoc(doc, fallback))
    writeDoc(doc, next)
    return next
  })
}
