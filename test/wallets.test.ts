import { describe, expect, test } from 'bun:test'
import { statSync } from 'node:fs'
import { join } from 'node:path'
import { encryptSecretPhrase } from '@/lib/ethnym-wallet'
import { WalletError } from '../src/lib/errors'
import { writeStore } from '../src/lib/store'
import { insertWallets } from '../src/lib/wallet-table'
import {
  addAccount,
  createPasswordWallet,
  deleteWallet,
  importKeystores,
  importSecretWallet,
  listWallets,
  loadWallets,
  migrateWallets,
  normalizeSecret,
  resolveWallet,
  revealSecret,
  selectWallet,
} from '../src/lib/wallets'
import { ANVIL, ANVIL_KEY_1, ANVIL_PHRASE, useTempHome, VITALIK } from './helpers'

const home = useTempHome()
const PASSWORD = 'correct horse'

async function code(promise: Promise<unknown>) {
  try {
    await promise
  } catch (error) {
    return error instanceof WalletError ? error.code : `not a WalletError: ${error}`
  }
  return 'no error'
}

describe('secrets', () => {
  test('a phrase is stored lowercase with single spaces', () => {
    expect(normalizeSecret('  Test test\ttest test test test\n test test test test test JUNK ')).toEqual({
      type: 'secret-phrase',
      secret: ANVIL_PHRASE,
    })
  })

  test('refuses a bad checksum, a wrong word count and an invalid key', () => {
    expect(() => normalizeSecret('test test test test test test test test test test test test')).toThrow(/checksum/)
    expect(() => normalizeSecret('hello world')).toThrow(/12, 15, 18, 21 or 24 words/)
    expect(() => normalizeSecret(`0x${'0'.repeat(64)}`)).toThrow(/valid private key/)
  })
})

describe('saved wallets', () => {
  test('the first wallet is selected; later ones are not', async () => {
    const first = await createPasswordWallet({ kind: '12-words', name: 'Main', password: PASSWORD })
    const second = await importSecretWallet({ secret: ANVIL_PHRASE, name: 'Anvil', password: PASSWORD })
    expect(first.selected).toBe(true)
    expect(second).toMatchObject({ address: ANVIL[0], selected: false, type: 'secret-phrase', account: 1 })
    expect((await listWallets()).map((w) => w.label)).toEqual(['Main', 'Anvil'])
  })

  test('files are private to the user', async () => {
    await createPasswordWallet({ kind: 'private-key', name: 'Key', password: PASSWORD })
    if (process.platform === 'win32') return
    expect(statSync(home.path()).mode & 0o777).toBe(0o700)
    for (const file of ['ethnym.db', 'ethnym.db-wal', 'ethnym.db-shm']) expect(statSync(join(home.path(), file)).mode & 0o777).toBe(0o600)
  })

  test('refuses the same address twice', async () => {
    await importSecretWallet({ secret: ANVIL_PHRASE, name: 'Anvil', password: PASSWORD })
    expect(await code(importSecretWallet({ secret: ANVIL_PHRASE, name: 'Again', password: PASSWORD }))).toBe('DUPLICATE')
  })

  test('finds wallets by label, address or id, and says when a name is ambiguous', async () => {
    const a = await importSecretWallet({ secret: ANVIL_PHRASE, name: 'Same', password: PASSWORD })
    await createPasswordWallet({ kind: '12-words', name: 'Same', password: PASSWORD })
    expect((await resolveWallet(ANVIL[0].toLowerCase())).wallet.id).toBe(a.id)
    expect((await resolveWallet(a.id)).wallet.address).toBe(ANVIL[0])
    expect(await code(resolveWallet('same'))).toBe('AMBIGUOUS_WALLET')
    expect(await code(resolveWallet('nope'))).toBe('WALLET_NOT_FOUND')
  })

  test('says when there are no wallets or none is selected', async () => {
    expect(await code(resolveWallet())).toBe('NO_WALLETS')
    const created = await createPasswordWallet({ kind: '12-words', name: 'Main', password: PASSWORD })
    await writeStore('state', { activeWallet: null })
    expect(await code(resolveWallet())).toBe('NO_WALLET_SELECTED')
    await selectWallet(created.address)
    expect((await resolveWallet()).wallet.id).toBe(created.id)
  })

  test("adds a phrase's accounts in order, as their own records", async () => {
    await importSecretWallet({ secret: ANVIL_PHRASE, name: 'Anvil', password: PASSWORD })
    const { wallet } = await resolveWallet('Anvil')
    const second = await addAccount(wallet, PASSWORD)
    expect(second).toMatchObject({ label: 'Anvil · Account 2', address: ANVIL[1], path: "m/44'/60'/0'/0/1", selected: true })
    const third = await addAccount(wallet, PASSWORD)
    expect(third.address).toBe(ANVIL[2])
    expect(await code(addAccount(wallet, 'wrong'))).toBe('WRONG_PASSWORD')
  })

  test('deleting checks the password and removes only that record', async () => {
    await importSecretWallet({ secret: ANVIL_PHRASE, name: 'Anvil', password: PASSWORD })
    const { wallet } = await resolveWallet('Anvil')
    await addAccount(wallet, PASSWORD)
    expect(await code(deleteWallet(wallet, 'wrong'))).toBe('WRONG_PASSWORD')
    await deleteWallet(wallet, PASSWORD)
    expect((await loadWallets()).map((w) => w.address)).toEqual([ANVIL[1]])
  })

  test('reveals the secret with the password', async () => {
    await importSecretWallet({ secret: ANVIL_KEY_1, name: 'Key', password: PASSWORD })
    const { wallet } = await resolveWallet('Key')
    expect(await revealSecret(wallet, PASSWORD)).toBe(ANVIL_KEY_1)
    expect(await code(revealSecret(wallet, 'wrong'))).toBe('WRONG_PASSWORD')
  })
})

describe('keystore import', () => {
  test('keeps wallet records whole, unknown fields included, and skips duplicates', async () => {
    const record = { ...encryptSecretPhrase(ANVIL_PHRASE, PASSWORD, 'Anvil'), futureField: { kept: true } }
    const result = await importKeystores([record, record], {})
    expect(result.imported.map((w) => w.address)).toEqual([ANVIL[0]])
    expect(result.skipped).toHaveLength(1)
    expect((await loadWallets())[0]).toMatchObject({ futureField: { kept: true } })
  })

  test('opens a plain v3 keystore to learn what it holds', async () => {
    const { meta: _meta, name: _name, ...plain } = encryptSecretPhrase(ANVIL_PHRASE, PASSWORD, 'x')
    expect(await code(importKeystores(plain, {}))).toBe('INVALID_INPUT')
    const result = await importKeystores(plain, { name: 'Foreign', password: async () => PASSWORD })
    expect(result.imported[0]).toMatchObject({ name: 'Foreign', address: ANVIL[0], type: 'secret-phrase', status: 'current' })
    expect(await code(importKeystores({ ...plain, id: 'other' }, { name: 'F', password: async () => 'nope' }))).toBe(
      'WRONG_PASSWORD',
    )
  })

  test('lists passkey records, which unlock only in the web wallet', async () => {
    const passkey = {
      id: '5b2f0c1e-8a6d-4f0e-9c3a-2d7b1e4f6a90',
      meta: {
        walletVersion: 1,
        type: 'passkey',
        kind: '12-words',
        secretSource: 'prf',
        rpId: 'ethnym.com',
        credentialId: '0xabcd',
        path: "m/44'/60'/0'/0/0",
        note: '',
      },
      name: 'coffeeshop.42',
      address: VITALIK,
    }
    await importKeystores(passkey, {})
    const [listed] = await listWallets()
    expect(listed).toMatchObject({ unlock: 'passkey', type: 'passkey', selected: true })
    const { wallet } = await resolveWallet()
    expect(await code(revealSecret(wallet, ''))).toBe('PASSKEY_UNSUPPORTED')
    // The record is only a cache of the passkey, so deleting it needs no check.
    await deleteWallet(wallet, '')
    expect(await loadWallets()).toEqual([])
  })
})

test('migrates legacy records without a password', async () => {
  const legacy = {
    ...encryptSecretPhrase(ANVIL_PHRASE, PASSWORD, 'Old'),
    meta: { type: 'password-keystore-seedphrase', umVersion: '0.0.1', note: 'old' },
  }
  insertWallets([legacy as never])
  expect((await listWallets())[0]?.status).toBe('outdated')
  expect(await migrateWallets()).toEqual({ upgraded: 1, newer: 0 })
  const [upgraded] = await loadWallets()
  expect(upgraded?.meta).toMatchObject({ walletVersion: 1, type: 'secret-phrase', path: "m/44'/60'/0'/0/0" })
  expect(upgraded?.meta).not.toHaveProperty('umVersion')
})
