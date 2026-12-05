import { expect, test } from 'bun:test'
import { join } from 'node:path'
import { encrypt } from '@/lib/crypto'
import { loadTransactions, recordTransaction } from '../src/lib/transactions'
import { backupFileName, createBackup, openBackup, restoreBackup } from '../src/lib/backup'
import { addContact, loadContacts } from '../src/lib/contacts'
import { qrRows } from '../src/lib/qr-text'
import { setOfflineMode } from '../src/lib/settings-store'
import { importSecretWallet, listWallets, loadState } from '../src/lib/wallets'
import { ANVIL, ANVIL_KEY_1, ANVIL_PHRASE, useTempHome, VITALIK } from './helpers'

const home = useTempHome()

/** Moves to a fresh, empty home folder, as on another device. */
function newDevice() {
  process.env.ETHNYM_HOME = join(home.path(), '..', `device-${crypto.randomUUID()}`)
}

test('a backup restores wallets, contacts and activity on another device', async () => {
  await importSecretWallet({ secret: ANVIL_PHRASE, name: 'Anvil', password: 'pw' })
  await addContact({ name: 'Vitalik', address: VITALIK })
  await recordTransaction({ txHash: '0xabc', from: ANVIL[0], to: VITALIK, chainId: 1, type: 'native', nativeValue: '1' })
  const { backup, counts } = await createBackup('backup pw')
  expect(backup).toMatchObject({ format: 'wallet-backup', version: 1, encryption: { kdf: 'PBKDF2', kdfIterations: 600_000, algorithm: 'AES-GCM-256' } })
  expect(counts).toMatchObject({ wallets: 1, contacts: 1, transactions: 1 })
  expect(JSON.stringify(backup)).not.toContain(ANVIL[0])

  newDevice()
  await setOfflineMode(true)
  await importSecretWallet({ secret: ANVIL_KEY_1, name: 'Here', password: 'pw' })
  await expect(openBackup(backup, 'wrong')).rejects.toMatchObject({ code: 'WRONG_PASSWORD' })
  const restored = await restoreBackup(await openBackup(backup, 'backup pw'))
  expect(restored.wallets).toEqual({ added: 1, skipped: 0 })
  expect((await listWallets()).map((w) => w.label)).toEqual(['Here', 'Anvil'])
  expect((await loadContacts())[0]?.address).toBe(VITALIK)
  expect((await loadTransactions())[0]?.txHash).toBe('0xabc')
  // Restoring again adds nothing; the device's own selection stays.
  expect((await restoreBackup(await openBackup(backup, 'backup pw'))).wallets).toEqual({ added: 0, skipped: 1 })
  expect((await loadState()).activeWallet?.address).toBe(ANVIL[1])
})

test('reads web wallet backups, including the old "um-wallet-backup" name', async () => {
  const payload = { wallets: [], activeWalletAddress: null, contacts: [], settings: { rpcList: [], activeRpc: null, offlineMode: false }, activity: [] }
  const { kdfSalt, iv, data } = await encrypt(JSON.stringify(payload), 'pw')
  const file = {
    format: 'um-wallet-backup',
    version: 1,
    createdAt: new Date().toISOString(),
    encryption: { kdf: 'PBKDF2', kdfHash: 'SHA-256', kdfIterations: 600_000, kdfSalt, algorithm: 'AES-GCM-256', iv },
    data,
  }
  expect(await openBackup(file, 'pw')).toMatchObject({ wallets: [], contacts: [] })
  await expect(openBackup({ ...file, format: 'other' }, 'pw')).rejects.toMatchObject({ code: 'INVALID_INPUT' })
  await expect(openBackup({ ...file, version: 2 }, 'pw')).rejects.toMatchObject({ code: 'UNSUPPORTED_WALLET' })
  expect(backupFileName(new Date('2026-12-03T10:00:00Z'))).toBe('ethnym-cli-backup-2026-12-03.json')
})

test('QR codes have a quiet zone and two modules per character', () => {
  const rows = qrRows(VITALIK)
  // A version-3 code is 29 modules; with a 2-module quiet zone, 33 wide and 17 rows high.
  expect(rows[0]).toHaveLength(33)
  expect(rows).toHaveLength(17)
  expect(rows[0]!.trim()).toBe('')
  expect(rows.join('')).toMatch(/^[ █▀▄]+$/)
})

test('moves the old activity.json to transactions-history.json the first time it reads it', async () => {
  const { mkdirSync, writeFileSync, existsSync } = await import('node:fs')
  mkdirSync(home.path(), { recursive: true })
  const old = [{ id: 1, txHash: `0x${'aa'.repeat(32)}`, from: ANVIL[0], to: VITALIK, chainId: 1, type: 'native', nativeValue: '1', timestamp: 1 }]
  writeFileSync(join(home.path(), 'activity.json'), JSON.stringify(old))
  expect(await loadTransactions()).toEqual(old as never)
  expect(existsSync(join(home.path(), 'activity.json'))).toBe(false)
  expect(existsSync(join(home.path(), 'transactions-history.json'))).toBe(true)
  // New records go to the new file, after the old ones.
  await recordTransaction({ txHash: `0x${'bb'.repeat(32)}`, from: ANVIL[0], to: VITALIK, chainId: 1, type: 'native', nativeValue: '2' })
  expect((await loadTransactions()).map((r) => r.id)).toEqual([1, 2])
})
