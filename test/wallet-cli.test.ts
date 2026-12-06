import { describe, expect, test } from 'bun:test'
import { z } from 'incur'
import { join } from 'node:path'
import { runCli, useTempHome } from './helpers'

useTempHome()

/** What wallet list prints. */
const Wallets = z.object({ wallets: z.unknown() })

describe('ethnym wallet, as an agent', () => {
  test('creates with ETHNYM_PASSWORD, and asks for it with a code otherwise', async () => {
    expect(await runCli(['wallet', 'create', '--name', 'Main'])).toMatchObject({
      exit: 1,
      data: { code: 'PASSWORD_REQUIRED' },
    })
    process.env.ETHNYM_PASSWORD = 'pw'
    const created = await runCli(['wallet', 'create', '--name', 'Main', '--kind', '24-words'])
    expect(created).toMatchObject({ exit: 0, data: { label: 'Main', selected: true, warnings: [] } })
    expect((await runCli(['wallet', 'list'], Wallets)).data.wallets).toHaveLength(1)
  })

  test('never reads a secret from stdin unless asked with --stdin', async () => {
    process.env.ETHNYM_PASSWORD = 'pw'
    const { exit, data } = await runCli(['wallet', 'import', '--name', 'X'], z.looseObject({ hint: z.unknown() }))
    expect(exit).toBe(1)
    expect(data).toMatchObject({ code: 'TTY_REQUIRED' })
    expect(data.hint).toContain('--stdin')
  })

  test('never reveals a secret without a terminal', async () => {
    process.env.ETHNYM_PASSWORD = 'pw'
    await runCli(['wallet', 'create', '--name', 'Main'])
    expect((await runCli(['wallet', 'reveal'])).data).toMatchObject({ code: 'TTY_REQUIRED' })
  })

  test('deleting needs --yes without a terminal', async () => {
    process.env.ETHNYM_PASSWORD = 'pw'
    await runCli(['wallet', 'create', '--name', 'Main'])
    expect((await runCli(['wallet', 'delete', 'Main'])).data).toMatchObject({ code: 'TTY_REQUIRED' })
    expect((await runCli(['wallet', 'delete', 'Main', '--yes'], z.object({ deleted: z.unknown() }))).data.deleted).toMatchObject({ label: 'Main' })
    expect((await runCli(['wallet', 'list'], Wallets)).data.wallets).toEqual([])
  })

  test('exports the record as the output', async () => {
    process.env.ETHNYM_PASSWORD = 'pw'
    const { data: created } = await runCli(['wallet', 'create', '--name', 'Main'], z.object({ id: z.unknown() }))
    const { data } = await runCli(['wallet', 'export'], z.looseObject({ crypto: z.object({ ciphertext: z.unknown() }) }))
    expect(data).toMatchObject({ id: created.id, name: 'Main', version: 3, meta: { type: 'secret-phrase' } })
    expect(data.crypto.ciphertext).toBeString()
  })

  test('makes Shamir shares as files and opens them without saving anything', async () => {
    const dir = join(process.env.ETHNYM_HOME as string, '..', 'shares')
    const { data: made } = await runCli(['shamir', 'create', '--shares', '2of3', '--name', 'Test', '--out-dir', dir], z.object({ scheme: z.unknown(), files: z.array(z.string()), address: z.unknown() }))
    expect(made.scheme).toBe('Any 2 of the 3 shares restore the wallet.')
    const [one, , three] = made.files
    expect((await runCli(['shamir', 'open', one!, three!])).data).toEqual({ address: made.address, account: 1, hidden: false })
    expect((await runCli(['shamir', 'open', one!])).data).toMatchObject({ code: 'INVALID_INPUT', hint: 'group 1: 1 of 2' })
    expect((await runCli(['shamir', 'open', join(dir, 'missing.txt')])).data).toMatchObject({ code: 'INVALID_INPUT' })
    expect((await runCli(['wallet', 'list'], Wallets)).data.wallets).toEqual([])
  })
})
