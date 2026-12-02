import type { ActivityRecord } from '@/types/activity'
import { readStore, writeStore } from './store'

// Outgoing activity: the web wallet's IndexedDB "activity" table, in
// activity.json. Session wallets (hidden, Shamir) never get records.

export async function loadActivity(): Promise<ActivityRecord[]> {
  return readStore<ActivityRecord[]>('activity.json', [])
}

export async function recordActivity(record: Omit<ActivityRecord, 'id' | 'timestamp'>): Promise<ActivityRecord> {
  const all = await loadActivity()
  const saved: ActivityRecord = { ...record, id: all.reduce((max, r) => Math.max(max, r.id ?? 0), 0) + 1, timestamp: Date.now() }
  await writeStore('activity.json', [...all, saved])
  return saved
}

/** Transactions sent from an address, newest first. */
export async function outgoingActivity(address: string, chainId?: number): Promise<ActivityRecord[]> {
  return (await loadActivity())
    .filter((r) => r.from.toLowerCase() === address.toLowerCase() && (chainId === undefined || r.chainId === chainId))
    .sort((a, b) => b.timestamp - a.timestamp)
}
