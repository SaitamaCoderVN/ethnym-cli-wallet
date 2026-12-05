import type { ActivityRecord } from '@/types/activity'
import { database, insertTransactionRow, transact } from './store'

// The transaction history: transactions sent from here, the web wallet's
// IndexedDB "activity" table, in the database's transactions table (one row per
// transaction, the web wallet's record as JSON). Session wallets (hidden,
// Shamir) never get records. Not to be confused with the logs
// (logs.ts), which logs everything done.

type Row = { id: number; record: string }

const toRecord = (row: Row): ActivityRecord => ({ ...(JSON.parse(row.record) as ActivityRecord), id: row.id })

/** Every sent transaction, oldest first. */
export async function loadTransactions(): Promise<ActivityRecord[]> {
  return (database().query('SELECT id, record FROM transactions ORDER BY timestamp, id').all() as Row[]).map(toRecord)
}

export async function recordTransaction(record: Omit<ActivityRecord, 'id' | 'timestamp'>): Promise<ActivityRecord> {
  const saved = { ...record, timestamp: Date.now() }
  return transact(() => {
    const db = database()
    insertTransactionRow(db, saved)
    const row = db.query('SELECT id, record FROM transactions WHERE chain_id = ? AND tx_hash = ?').get(saved.chainId, saved.txHash.toLowerCase()) as Row
    return toRecord(row)
  })
}

/**
 * Adds transactions from a backup, skipping ones already here (same chain and
 * hash). Returns how many were added and skipped.
 */
export function mergeTransactions(records: ActivityRecord[]): { added: number; skipped: number } {
  return transact(() => {
    const db = database()
    let added = 0
    for (const record of records) {
      const { id: _id, ...rest } = record
      if (insertTransactionRow(db, rest)) added++
    }
    return { added, skipped: records.length - added }
  })
}

/** Transactions sent from an address, newest first. */
export async function sentTransactions(address: string, chainId?: number): Promise<ActivityRecord[]> {
  const rows =
    chainId === undefined
      ? database().query('SELECT id, record FROM transactions WHERE from_address = ? ORDER BY timestamp DESC, id DESC').all(address.toLowerCase())
      : database().query('SELECT id, record FROM transactions WHERE from_address = ? AND chain_id = ? ORDER BY timestamp DESC, id DESC').all(address.toLowerCase(), chainId)
  return (rows as Row[]).map(toRecord)
}
