import { expect, test } from 'bun:test'
import { existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { loadLogs, logsOn } from '../src/lib/logs'
import { loadContacts } from '../src/lib/contacts'
import { closeDatabase, database, readDoc, transact, updateStore, writeDoc } from '../src/lib/store'
import { loadTransactions, sentTransactions } from '../src/lib/transactions'
import { insertWallets, walletCount } from '../src/lib/wallet-table'
import { importSecretWallet, listWallets, loadState, loadWallets, resolveWallet, selectWallet } from '../src/lib/wallets'
import { getAddress } from 'viem'
import { encryptSecretPhrase } from '../src/lib/ethnym-wallet'
import { ANVIL, ANVIL_PHRASE, useTempHome, VITALIK } from './helpers'

const home = useTempHome()

const tx = (n: number, extra: object = {}) => ({
  id: n,
  txHash: `0x${String(n).repeat(64).slice(0, 64)}`,
  from: ANVIL[0],
  to: VITALIK,
  chainId: 1,
  type: 'native',
  nativeValue: String(n),
  timestamp: n,
  ...extra,
})

function writeJson(file: string, value: unknown) {
  mkdirSync(home.path(), { recursive: true })
  writeFileSync(join(home.path(), file), typeof value === 'string' ? value : JSON.stringify(value))
}

test('the first run imports the JSON files from before the database, and keeps them in pre-sqlite/', async () => {
  const wallet = encryptSecretPhrase(ANVIL_PHRASE, 'pw', 'Anvil')
  writeJson('wallets.json', [wallet])
  writeJson('state.json', { activeWallet: { id: wallet.id, address: wallet.address } })
  writeJson('address-book.json', [{ id: 'c1', name: 'Vitalik', address: VITALIK }])
  // Sent transactions, under both names they had; the same one in both is kept once.
  writeJson('activity.json', [tx(1), tx(2)])
  writeJson('transactions-history.json', [tx(2), tx(3)])
  // The logs from before the database, with a line a crash cut short.
  const entry = (time: string, text: string, action = 'contact.add') => JSON.stringify({ time, action, text, via: 'cli' })
  writeJson('activity.jsonl', `${entry('2026-12-01T00:00:00.000Z', 'first', 'log.on')}\n${entry('2026-12-02T00:00:00.000Z', 'second')}\n{"time":"2026-12-0`)
  writeJson('settings.json', { rpcList: [], activeRpc: null, offlineMode: false, activityLog: true })

  expect((await listWallets()).map((w) => w.address)).toEqual([ANVIL[0]])
  expect(walletCount()).toBe(1)
  expect((await loadState()).activeWallet?.address).toBe(ANVIL[0])
  expect((await loadContacts())[0]?.name).toBe('Vitalik')
  expect((await loadTransactions()).map((r) => r.nativeValue)).toEqual(['1', '2', '3'])
  expect((await sentTransactions(ANVIL[0].toLowerCase(), 1)).map((r) => r.nativeValue)).toEqual(['3', '2', '1'])
  expect((await loadLogs()).map((e) => [e.action, e.text])).toEqual([['contact.add', 'second'], ['logs.on', 'first']])
  expect(await logsOn()).toBe(true)

  for (const file of ['wallets.json', 'state.json', 'address-book.json', 'settings.json', 'activity.json', 'transactions-history.json', 'activity.jsonl']) {
    expect(existsSync(join(home.path(), file))).toBe(false)
    expect(existsSync(join(home.path(), 'pre-sqlite', file))).toBe(true)
  }
  if (process.platform !== 'win32') expect(statSync(join(home.path(), 'pre-sqlite')).mode & 0o777).toBe(0o700)

  // A JSON file that turns up later (an older ethnym) is left alone.
  closeDatabase()
  writeJson('address-book.json', [])
  expect((await loadContacts()).length).toBe(1)
  expect(existsSync(join(home.path(), 'address-book.json'))).toBe(true)
})

test("a JSON file that can't be read stops the import, changing nothing", async () => {
  writeJson('address-book.json', [{ id: 'c1', name: 'Vitalik', address: VITALIK }])
  writeJson('wallets.json', '[{"id": "cut short')
  await expect(listWallets()).rejects.toMatchObject({ code: 'STORAGE_ERROR', message: expect.stringContaining('wallets.json') })
  expect(readFileSync(join(home.path(), 'wallets.json'), 'utf8')).toBe('[{"id": "cut short')
  expect(existsSync(join(home.path(), 'address-book.json'))).toBe(true)

  // A wallet without an address is never dropped quietly: the import stops.
  writeJson('wallets.json', [{ id: 'no-address' }])
  await expect(listWallets()).rejects.toMatchObject({ code: 'STORAGE_ERROR', message: expect.stringContaining('no address') })
  expect(existsSync(join(home.path(), 'wallets.json'))).toBe(true)

  // Fixed, it imports on the next run.
  writeJson('wallets.json', [])
  expect(await listWallets()).toEqual([])
  expect((await loadContacts()).length).toBe(1)
  expect(existsSync(join(home.path(), 'pre-sqlite', 'address-book.json'))).toBe(true)
})

test('a transaction that throws changes nothing, and must be synchronous', async () => {
  writeDoc('state', { activeWallet: null })
  expect(() =>
    transact(() => {
      writeDoc('state', { activeWallet: { id: 'x', address: ANVIL[0] } })
      throw new Error('no')
    }),
  ).toThrow('no')
  expect(readDoc('state', {})).toEqual({ activeWallet: null })
  expect(() => transact(() => Promise.resolve(1))).toThrow('synchronous')
})

test('processes writing at once lose no change', async () => {
  database() // created once, as the first run would
  const script = join(home.path(), '..', 'writer.ts')
  writeFileSync(
    script,
    `import { updateStore } from ${JSON.stringify(join(import.meta.dir, '..', 'src', 'lib', 'store.ts'))}
for (let i = 0; i < 100; i++) await updateStore('state', { n: 0 }, (s) => ({ ...s, n: (s.n ?? 0) + 1 }))`,
  )
  const writers = Array.from({ length: 4 }, () => Bun.spawn([process.execPath, script], { env: { ...process.env }, stderr: 'pipe' }))
  const codes = await Promise.all(writers.map((w) => w.exited))
  expect(codes).toEqual([0, 0, 0, 0])
  await updateStore<{ n?: number }>('state', {}, (s) => ({ ...s, n: (s.n ?? 0) + 1 }))
  expect(readDoc<{ n: number }>('state', { n: 0 }).n).toBe(401)
}, 60_000)

test('thousands of wallets: one row each, found by address or id without reading them all', async () => {
  await importSecretWallet({ secret: ANVIL_PHRASE, name: 'Anvil', password: 'pw' })
  const [template] = await loadWallets()
  const many = Array.from({ length: 5000 }, (_, i) => ({
    ...template!,
    id: crypto.randomUUID(),
    name: `W${i}`,
    address: getAddress(`0x${(i + 1).toString(16).padStart(40, '0')}`),
  }))
  insertWallets(many)
  expect(walletCount()).toBe(5001)
  expect((await resolveWallet(many[4321]!.address.toLowerCase())).wallet.name).toBe('W4321')
  expect((await resolveWallet(many[10]!.id.toUpperCase())).wallet.name).toBe('W10')
  expect((await resolveWallet()).wallet.address).toBe(ANVIL[0])
  await selectWallet(many[99]!.address)
  expect((await resolveWallet()).wallet.name).toBe('W99')
  expect((await listWallets()).length).toBe(5001)
  await expect(importSecretWallet({ secret: ANVIL_PHRASE, name: 'Again', password: 'pw' })).rejects.toMatchObject({ code: 'DUPLICATE' })
  const plan = (sql: string) => JSON.stringify(database().query(`EXPLAIN QUERY PLAN ${sql}`).all('x'))
  expect(plan('SELECT record FROM wallets WHERE address = ?')).toContain('wallets_by_address')
  expect(plan('SELECT record FROM wallets WHERE id = ?')).toContain('wallets_by_id')
})
