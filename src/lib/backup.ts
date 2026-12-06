import { decrypt, encrypt, KDF_ITERATIONS } from '@/lib/crypto'
import type { ActivityRecord } from '@/types/activity'
import type { Contact } from '@/types/contact'
import type { SafeProposalRecord, SafeRecord } from '@/types/safe'
import type { Wallet } from '@/types/wallet'
import { type LogEntry, exportLogs, addLog, mergeLogs } from './logs'
import { customNfts, customTokens, type NftCollection, type TokenListToken } from './assets'
import { loadContacts } from './contacts'
import { WalletError } from './errors'
import { report } from './progress'
import { loadProposals } from './safe/proposals'
import { loadSafes } from './safe/safes'
import { loadSettings, type Settings } from './settings-store'
import { readDoc, transact, writeDoc } from './store'
import { loadTransactions, mergeTransactions } from './transactions'
import { addNewWallets, walletsWithAddress } from './wallet-table'
import { loadState, loadWallets } from './wallets'

// The full-device backup file, the web wallet's "wallet-backup" format:
// self-describing, PBKDF2-SHA256 (600,000 iterations) then AES-GCM-256 over
// a JSON payload. Anyone can decrypt it with the recipe in the web wallet's
// local-device-backup.tsx; nothing in it is ethnym-specific. The terminal adds
// custom tokens and NFT collections, Safes, Safe proposals and the logs
// to the payload, which the web leaves out. Touch ID and SSH links stay behind:
// they only work on this device, or with its ssh-agent; link again after restoring.
//
// A plain backup ("wallet-backup-plain") is the same payload, not encrypted, for
// reading or for tools. Wallet keys in it are still encrypted with their own
// passwords, but addresses, contacts and history are in the clear.

export type WalletBackup = {
  format: 'wallet-backup'
  version: 1
  createdAt: string
  encryption: {
    kdf: 'PBKDF2'
    kdfHash: 'SHA-256'
    kdfIterations: number
    kdfSalt: string
    algorithm: 'AES-GCM-256'
    iv: string
  }
  data: string
}

/** What a backup holds once decrypted. */
export type BackupContents = {
  wallets: Wallet[]
  /** The selected saved wallet. Never a session wallet. */
  activeWalletAddress: string | null
  contacts: Contact[]
  settings: Partial<Settings>
  activity: ActivityRecord[]
  customTokens?: TokenListToken[]
  customNfts?: NftCollection[]
  /** The terminal's own: Safe accounts, proposals waiting for signers, and the logs. */
  safes?: SafeRecord[]
  safeProposals?: SafeProposalRecord[]
  logs?: LogEntry[]
}

/** A backup that isn't encrypted: the same contents, readable as they are. */
export type PlainBackup = {
  format: 'wallet-backup-plain'
  version: 1
  createdAt: string
  contents: BackupContents
}

/** Everything a backup holds, read in one go. */
async function gatherContents(): Promise<BackupContents> {
  const state = await loadState()
  return {
    wallets: await loadWallets(),
    activeWalletAddress: state.activeWallet?.address ?? null,
    contacts: await loadContacts(),
    settings: await loadSettings(),
    activity: await loadTransactions(),
    customTokens: await customTokens(),
    customNfts: await customNfts(),
    safes: await loadSafes(),
    safeProposals: await loadProposals(),
    logs: exportLogs(),
  }
}

export type BackupCounts = ReturnType<typeof countsOf>

export async function createBackup(password: string): Promise<{ backup: WalletBackup; counts: BackupCounts }> {
  const contents = await gatherContents()
  report('Encrypting the backup with your password (600,000 rounds of PBKDF2)…')
  const { kdfSalt, iv, data } = await encrypt(JSON.stringify(contents), password)
  const backup: WalletBackup = {
    format: 'wallet-backup',
    version: 1,
    createdAt: new Date().toISOString(),
    encryption: { kdf: 'PBKDF2', kdfHash: 'SHA-256', kdfIterations: KDF_ITERATIONS, kdfSalt, algorithm: 'AES-GCM-256', iv },
    data,
  }
  const counts = countsOf(contents)
  await addLog({ action: 'backup.create', text: `Made an encrypted device backup: ${countsText(counts)}` })
  return { backup, counts }
}

/** A backup that isn't encrypted. Wallet keys stay encrypted with their passwords; everything else is readable. */
export async function createPlainBackup(): Promise<{ backup: PlainBackup; counts: BackupCounts }> {
  const contents = await gatherContents()
  const counts = countsOf(contents)
  await addLog({ action: 'backup.create', text: `Made a plain (not encrypted) device backup: ${countsText(counts)}` })
  return { backup: { format: 'wallet-backup-plain', version: 1, createdAt: new Date().toISOString(), contents }, counts }
}

function countsText(c: BackupCounts): string {
  return `${c.wallets} wallets, ${c.contacts} contacts, ${c.transactions} sent transactions, ${c.safes} Safes, ${c.logs} log entries`
}

/** Whether a backup file's JSON is a plain backup, which opens without a password. */
export function isPlainBackup(json: unknown): json is PlainBackup {
  return !!json && typeof json === 'object' && (json as { format?: unknown }).format === 'wallet-backup-plain'
}

/** The file name, like the web wallet's ethnym-web-wallet-backup-YYYY-MM-DD.json. Plain ones say so. */
export function backupFileName(date = new Date(), { plain = false } = {}): string {
  return `ethnym-cli-backup-${plain ? 'plain-' : ''}${date.toISOString().slice(0, 10)}.json`
}

/** A merge's added and skipped counts, without the rest of its result. */
function count({ added, skipped }: { added: number; skipped: number }) {
  return { added, skipped }
}

function countsOf(contents: BackupContents) {
  return {
    wallets: contents.wallets.length,
    contacts: contents.contacts.length,
    transactions: contents.activity.length,
    rpcs: contents.settings.rpcList?.length ?? 0,
    tokens: contents.customTokens?.length ?? 0,
    nfts: contents.customNfts?.length ?? 0,
    safes: contents.safes?.length ?? 0,
    proposals: contents.safeProposals?.length ?? 0,
    logs: contents.logs?.length ?? 0,
  }
}

/** A plain backup's contents, checked like a decrypted one's. */
export function openPlainBackup(json: unknown): BackupContents {
  if (!isPlainBackup(json) || json.version !== 1 || !json.contents || typeof json.contents !== 'object') {
    throw new WalletError('INVALID_INPUT', "That isn't a plain ETHnym backup this app knows", { hint: 'Update ethnym.' })
  }
  return checkContents(json.contents)
}

/** Decrypts a backup file's JSON. Accepts the format's old name, "um-wallet-backup". */
export async function openBackup(json: unknown, password: string): Promise<BackupContents> {
  const file = json as Partial<WalletBackup> & { format?: string }
  if (!file || typeof file !== 'object' || (file.format !== 'wallet-backup' && file.format !== 'um-wallet-backup')) {
    throw new WalletError('INVALID_INPUT', "That isn't an ETHnym backup file")
  }
  const { encryption } = file
  if (
    file.version !== 1 ||
    !encryption ||
    encryption.kdf !== 'PBKDF2' ||
    encryption.kdfHash !== 'SHA-256' ||
    encryption.algorithm !== 'AES-GCM-256' ||
    encryption.kdfIterations !== KDF_ITERATIONS ||
    typeof file.data !== 'string'
  ) {
    throw new WalletError('UNSUPPORTED_WALLET', 'This backup uses a version or encryption this app does not know', {
      hint: 'Update ethnym.',
    })
  }
  let plaintext: string
  report('Decrypting the backup…')
  try {
    plaintext = await decrypt({ kdfSalt: encryption.kdfSalt, iv: encryption.iv, data: file.data }, password)
  } catch {
    // AES-GCM's tag doesn't match: almost always a wrong password.
    throw new WalletError('WRONG_PASSWORD', 'Wrong backup password')
  }
  return checkContents(JSON.parse(plaintext) as Partial<BackupContents>)
}

function checkContents(contents: Partial<BackupContents>): BackupContents {
  if (!Array.isArray(contents.wallets)) throw new WalletError('INVALID_INPUT', 'The backup has no wallet list')
  if (contents.wallets.some((w) => typeof (w as Partial<Wallet> | null)?.address !== 'string')) {
    throw new WalletError('INVALID_INPUT', 'The backup has a wallet without an address', { hint: 'Nothing was restored.' })
  }
  return {
    ...contents,
    wallets: contents.wallets,
    activeWalletAddress: contents.activeWalletAddress ?? null,
    contacts: contents.contacts ?? [],
    settings: contents.settings ?? {},
    activity: contents.activity ?? [],
  }
}

export type RestoreCounts = Record<'wallets' | 'contacts' | 'transactions' | 'rpcs' | 'tokens' | 'nfts' | 'safes' | 'proposals' | 'logs', { added: number; skipped: number }>


/** Adds the items not already here, keyed by `key`; existing ones win. */
function merge<T>(existing: T[], incoming: T[] | undefined, key: (item: T) => string) {
  const seen = new Set(existing.map(key))
  const added: T[] = []
  for (const item of incoming ?? []) {
    const k = key(item)
    if (seen.has(k)) continue
    seen.add(k)
    added.push(item)
  }
  return { merged: [...existing, ...added], added: added.length, skipped: (incoming?.length ?? 0) - added.length }
}

/**
 * Restores a backup into this device, merging, in one transaction: anything
 * already here stays as it is (wallets and contacts by address, transactions by
 * chain and hash, RPCs by URL, tokens and collections by chain and address,
 * Safes by address, proposals by id, log entries by time and text). Settings
 * such as offline mode and the active RPCs are left alone. Wallet records are
 * kept whole, unknown fields included. If no wallet is selected, the backup's
 * selection is. A restored Safe whose name is taken here gets " (restored)".
 */
export async function restoreBackup(contents: BackupContents): Promise<RestoreCounts> {
  report('Merging it into this device…')
  const counts = transact(() => {
    const { added: walletsAdded, skipped: walletsSkipped } = addNewWallets(contents.wallets)
    const wallets = { added: walletsAdded.length, skipped: walletsSkipped }
    const contacts = merge(readDoc<Contact[]>('address-book', []), contents.contacts, (c) => c.address.toLowerCase())
    const settings = readDoc<Partial<Settings>>('settings', {})
    const rpcs = merge(settings.rpcList ?? [], contents.settings.rpcList, (r) => `${r.chainId}:${r.url}`)
    const tokens = merge(readDoc<TokenListToken[]>('custom-tokens', []), contents.customTokens, (t) => `${t.chainId}:${t.address.toLowerCase()}`)
    const nfts = merge(readDoc<NftCollection[]>('custom-nfts', []), contents.customNfts, (c) => `${c.chainId}:${c.address.toLowerCase()}`)
    const safesHere = readDoc<SafeRecord[]>('safes', [])
    const names = new Set(safesHere.map((s) => s.name.toLowerCase()))
    const incomingSafes = (contents.safes ?? []).map((s) => {
      if (!names.has(s.name.toLowerCase())) return (names.add(s.name.toLowerCase()), s)
      const name = `${s.name} (restored)`
      names.add(name.toLowerCase())
      return { ...s, name }
    })
    const safes = merge(safesHere, incomingSafes, (s) => s.address.toLowerCase())
    const proposals = merge(readDoc<SafeProposalRecord[]>('safe-proposals', []), contents.safeProposals, (p) => p.id)

    writeDoc('address-book', contacts.merged)
    writeDoc('settings', { ...settings, rpcList: rpcs.merged })
    writeDoc('custom-tokens', tokens.merged)
    writeDoc('custom-nfts', nfts.merged)
    writeDoc('safes', safes.merged)
    writeDoc('safe-proposals', proposals.merged)
    const transactions = mergeTransactions(contents.activity)
    const logs = mergeLogs(contents.logs ?? [])

    const state = readDoc<Record<string, unknown> & { activeWallet?: unknown }>('state', {})
    const selectable = contents.activeWalletAddress ? walletsWithAddress(contents.activeWalletAddress)[0] : undefined
    if (!state.activeWallet && selectable) writeDoc('state', { ...state, activeWallet: { id: selectable.id, address: selectable.address } })

    return {
      wallets: count(wallets),
      contacts: count(contacts),
      transactions,
      rpcs: count(rpcs),
      tokens: count(tokens),
      nfts: count(nfts),
      safes: count(safes),
      proposals: count(proposals),
      logs,
    }
  })
  await addLog({
    action: 'backup.restore',
    text: `Restored a device backup: ${counts.wallets.added} wallets, ${counts.contacts.added} contacts, ${counts.transactions.added} sent transactions and ${counts.safes.added} Safes added (${counts.wallets.skipped} wallets were already here)`,
  })
  return counts
}
