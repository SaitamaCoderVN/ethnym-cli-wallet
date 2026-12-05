import type { Wallet } from '@/types/wallet'
import { database, insertWalletRow, transact } from './store'

// The wallets table (store.ts): saved wallets, one row each, so adding or
// deleting one touches one row however many there are. Each row holds the web
// wallet's record whole, with lowercase copies of its address and id to look
// it up by. Rows keep the order wallets were added, like the web wallet's list.
// A phrase's accounts share their keystore's id: a record is its id and address
// together.

type Row = { record: string }

const records = (rows: unknown[]) => (rows as Row[]).map((r) => JSON.parse(r.record) as Wallet)

/** Every saved wallet, in the order added. */
export function allWallets(): Wallet[] {
  return records(database().query('SELECT record FROM wallets ORDER BY position').all())
}

export function walletCount(): number {
  return (database().query('SELECT count(*) AS n FROM wallets').get() as { n: number }).n
}

/** Saved wallets with this address, any case: one, unless a list from before had it twice. */
export function walletsWithAddress(address: string): Wallet[] {
  return records(database().query('SELECT record FROM wallets WHERE address = ? ORDER BY position').all(address.toLowerCase()))
}

/** Saved wallets with this id, any case: a phrase's accounts share one. */
export function walletsWithId(id: string): Wallet[] {
  return records(database().query('SELECT record FROM wallets WHERE id = ? ORDER BY position').all(id.toLowerCase()))
}

/** The record with this id and address, if it's saved. */
export function findWalletRecord(id: string, address: string): Wallet | undefined {
  return walletsWithAddress(address).find((w) => w.id === id)
}

export function isSavedAddress(address: string): boolean {
  return database().query('SELECT 1 FROM wallets WHERE address = ? LIMIT 1').get(address.toLowerCase()) !== null
}

/** Every saved address, as saved. Cheaper than reading the records. */
export function savedAddresses(): string[] {
  return (database().query("SELECT json_extract(record, '$.address') AS address FROM wallets ORDER BY position").all() as { address: string }[]).map((r) => r.address)
}

/** Adds records after the others, in one transaction. Callers check for duplicates first. */
export function insertWallets(list: Wallet[]): void {
  if (!list.length) return
  transact(() => {
    const db = database()
    for (const record of list) insertWalletRow(db, record)
  })
}

/** Adds the records whose address isn't saved yet (nor earlier in `list`), in order. */
export function addNewWallets(list: Wallet[]): { added: Wallet[]; skipped: number } {
  return transact(() => {
    const seen = new Set<string>()
    const added = list.filter((record) => {
      const address = record.address.toLowerCase()
      const fresh = !seen.has(address) && !isSavedAddress(address)
      seen.add(address)
      return fresh
    })
    insertWallets(added)
    return { added, skipped: list.length - added.length }
  })
}

/** Deletes one record (its id and address). Returns whether it was there. */
export function removeWalletRecord(wallet: Wallet): boolean {
  return database().query('DELETE FROM wallets WHERE id = ? AND address = ?').run(wallet.id.toLowerCase(), wallet.address.toLowerCase()).changes > 0
}

/**
 * Replaces the records `change` returns a new one for (undefined leaves a
 * record as it is), in place, in one transaction. Returns how many changed.
 */
export function rewriteWallets(change: (wallet: Wallet) => Wallet | undefined): number {
  return transact(() => {
    const db = database()
    let changed = 0
    for (const row of db.query('SELECT position, record FROM wallets ORDER BY position').all() as { position: number; record: string }[]) {
      const next = change(JSON.parse(row.record) as Wallet)
      if (!next) continue
      db.query('UPDATE wallets SET id = ?, address = ?, record = ? WHERE position = ?').run(next.id.toLowerCase(), next.address.toLowerCase(), JSON.stringify(next), row.position)
      changed++
    }
    return changed
  })
}
