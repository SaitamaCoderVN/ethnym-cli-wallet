import type { ActivityRecord } from '@/types/activity'
import { readStore, writeStore } from './store'

// The transaction history: transactions sent from here, the web wallet's
// IndexedDB "activity" table, in transactions-history.json (activity.json
// before). Session wallets (hidden, Shamir) never get records. Not to be
// confused with the activity log (activity-log.ts), which logs everything done.

export async function loadTransactions(): Promise<ActivityRecord[]> {
  return readStore<ActivityRecord[]>('transactions-history.json', [])
}

export async function recordTransaction(record: Omit<ActivityRecord, 'id' | 'timestamp'>): Promise<ActivityRecord> {
  const all = await loadTransactions()
  const saved: ActivityRecord = { ...record, id: all.reduce((max, r) => Math.max(max, r.id ?? 0), 0) + 1, timestamp: Date.now() }
  await writeStore('transactions-history.json', [...all, saved])
  return saved
}

/** Transactions sent from an address, newest first. */
export async function sentTransactions(address: string, chainId?: number): Promise<ActivityRecord[]> {
  return (await loadTransactions())
    .filter((r) => r.from.toLowerCase() === address.toLowerCase() && (chainId === undefined || r.chainId === chainId))
    .sort((a, b) => b.timestamp - a.timestamp)
}
