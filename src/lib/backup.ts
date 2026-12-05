import { decrypt, encrypt, KDF_ITERATIONS } from '@/lib/crypto'
import type { ActivityRecord } from '@/types/activity'
import type { Contact } from '@/types/contact'
import type { Wallet } from '@/types/wallet'
import { loadTransactions } from './transactions'
import { logActivity } from './activity-log'
import { customNfts, customTokens, type NftCollection, type TokenListToken } from './assets'
import { loadContacts } from './contacts'
import { WalletError } from './errors'
import { report } from './progress'
import { loadSettings, type Settings } from './settings-store'
import { readStore, writeStore } from './store'
import { loadState, loadWallets, selectWallet } from './wallets'

// The full-device backup file, the web wallet's "wallet-backup" format:
// self-describing, PBKDF2-SHA256 (600,000 iterations) then AES-GCM-256 over
// a JSON payload. Anyone can decrypt it with the recipe in the web wallet's
// local-device-backup.tsx; nothing in it is ethnym-specific. The terminal adds
// custom tokens and NFT collections to the payload, which the web leaves out.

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
}

export async function createBackup(password: string): Promise<{ backup: WalletBackup; counts: ReturnType<typeof countsOf> }> {
  const wallets = await loadWallets()
  const state = await loadState()
  const contents: BackupContents = {
    wallets,
    activeWalletAddress: state.activeWallet?.address ?? null,
    contacts: await loadContacts(),
    settings: await loadSettings(),
    activity: await loadTransactions(),
    customTokens: await customTokens(),
    customNfts: await customNfts(),
  }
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
  await logActivity({ action: 'backup.create', text: `Made a device backup: ${counts.wallets} wallets, ${counts.contacts} contacts, ${counts.transactions} sent transactions` })
  return { backup, counts }
}

/** The file name, like the web wallet's ethnym-web-wallet-backup-YYYY-MM-DD.json. */
export function backupFileName(date = new Date()): string {
  return `ethnym-cli-backup-${date.toISOString().slice(0, 10)}.json`
}

function countsOf(contents: BackupContents) {
  return {
    wallets: contents.wallets.length,
    contacts: contents.contacts.length,
    transactions: contents.activity.length,
    rpcs: contents.settings.rpcList?.length ?? 0,
    tokens: contents.customTokens?.length ?? 0,
    nfts: contents.customNfts?.length ?? 0,
  }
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
  const contents = JSON.parse(plaintext) as Partial<BackupContents>
  if (!Array.isArray(contents.wallets)) throw new WalletError('INVALID_INPUT', 'The backup has no wallet list')
  return {
    ...contents,
    wallets: contents.wallets,
    activeWalletAddress: contents.activeWalletAddress ?? null,
    contacts: contents.contacts ?? [],
    settings: contents.settings ?? {},
    activity: contents.activity ?? [],
  }
}

export type RestoreCounts = Record<'wallets' | 'contacts' | 'transactions' | 'rpcs' | 'tokens' | 'nfts', { added: number; skipped: number }>

const same = (a: string, b: string) => a.toLowerCase() === b.toLowerCase()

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
 * Restores a backup into this device's files, merging: anything already here
 * stays as it is (wallets by address, contacts by address, activity by hash,
 * RPCs by URL, tokens and collections by chain and address). Settings such as
 * offline mode and the active RPCs are left alone. Wallet records are kept
 * whole, unknown fields included. If no wallet is selected, the backup's
 * selection is.
 */
export async function restoreBackup(contents: BackupContents): Promise<RestoreCounts> {
  report('Merging it into this device…')
  const wallets = merge(await loadWallets(), contents.wallets, (w) => w.address.toLowerCase())
  const contacts = merge(await loadContacts(), contents.contacts, (c) => c.address.toLowerCase())
  const activity = merge(await loadTransactions(), contents.activity, (a) => `${a.chainId}:${a.txHash.toLowerCase()}`)
  const settings = await loadSettings()
  const rpcs = merge(settings.rpcList, contents.settings.rpcList, (r) => `${r.chainId}:${r.url}`)
  const tokens = merge(await customTokens(), contents.customTokens, (t) => `${t.chainId}:${t.address.toLowerCase()}`)
  const nfts = merge(await customNfts(), contents.customNfts, (c) => `${c.chainId}:${c.address.toLowerCase()}`)

  await writeStore('wallets.json', wallets.merged)
  await writeStore('address-book.json', contacts.merged)
  await writeStore('transactions-history.json', activity.merged)
  await writeStore('settings.json', { ...(await readStore('settings.json', {})), rpcList: rpcs.merged })
  await writeStore('custom-tokens.json', tokens.merged)
  await writeStore('custom-nfts.json', nfts.merged)

  const state = await loadState()
  const selectable = contents.activeWalletAddress && wallets.merged.find((w) => same(w.address, contents.activeWalletAddress!))
  if (!state.activeWallet && selectable) await selectWallet(selectable.address)

  const count = ({ added, skipped }: { added: number; skipped: number }) => ({ added, skipped })
  await logActivity({
    action: 'backup.restore',
    text: `Restored a device backup: ${wallets.added} wallets, ${contacts.added} contacts and ${activity.added} sent transactions added (${wallets.skipped} wallets were already here)`,
  })
  return {
    wallets: count(wallets),
    contacts: count(contacts),
    transactions: count(activity),
    rpcs: count(rpcs),
    tokens: count(tokens),
    nfts: count(nfts),
  }
}
