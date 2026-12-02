import { afterAll, beforeAll, describe, expect, test } from 'bun:test'
import cli from '../src/cli'
import { join } from 'node:path'
import { useTempHome } from './helpers'

useTempHome()

// Run as an agent would: no terminal on either end, so nothing may prompt.
const tty = { stdin: process.stdin.isTTY, stdout: process.stdout.isTTY }
beforeAll(() => {
  process.stdin.isTTY = false
  process.stdout.isTTY = false
})
afterAll(() => {
  process.stdin.isTTY = tty.stdin
  process.stdout.isTTY = tty.stdout
})

async function run(argv: string[]) {
  let stdout = ''
  let code = 0
  await cli.serve([...argv, '--json'], {
    stdout: (s) => {
      stdout += s
    },
    exit: (c) => {
      code = c
    },
  })
  return { code, data: JSON.parse(stdout) }
}

describe('ethnym wallet, as an agent', () => {
  test('creates with ETHNYM_PASSWORD, and asks for it with a code otherwise', async () => {
    expect(await run(['wallet', 'create', '--name', 'Main'])).toMatchObject({
      code: 1,
      data: { code: 'PASSWORD_REQUIRED' },
    })
    process.env.ETHNYM_PASSWORD = 'pw'
    const created = await run(['wallet', 'create', '--name', 'Main', '--kind', '24-words'])
    expect(created).toMatchObject({ code: 0, data: { label: 'Main', selected: true, warnings: [] } })
    expect((await run(['wallet', 'list'])).data.wallets).toHaveLength(1)
  })

  test('never reads a secret from stdin unless asked with --stdin', async () => {
    process.env.ETHNYM_PASSWORD = 'pw'
    const { code, data } = await run(['wallet', 'import', '--name', 'X'])
    expect(code).toBe(1)
    expect(data).toMatchObject({ code: 'TTY_REQUIRED' })
    expect(data.hint).toContain('--stdin')
  })

  test('never reveals a secret without a terminal', async () => {
    process.env.ETHNYM_PASSWORD = 'pw'
    await run(['wallet', 'create', '--name', 'Main'])
    expect((await run(['wallet', 'reveal'])).data).toMatchObject({ code: 'TTY_REQUIRED' })
  })

  test('deleting needs --yes without a terminal', async () => {
    process.env.ETHNYM_PASSWORD = 'pw'
    await run(['wallet', 'create', '--name', 'Main'])
    expect((await run(['wallet', 'delete', 'Main'])).data).toMatchObject({ code: 'TTY_REQUIRED' })
    expect((await run(['wallet', 'delete', 'Main', '--yes'])).data.deleted).toMatchObject({ label: 'Main' })
    expect((await run(['wallet', 'list'])).data.wallets).toEqual([])
  })

  test('exports the record as the output', async () => {
    process.env.ETHNYM_PASSWORD = 'pw'
    const { data: created } = await run(['wallet', 'create', '--name', 'Main'])
    const { data } = await run(['wallet', 'export'])
    expect(data).toMatchObject({ id: created.id, name: 'Main', version: 3, meta: { type: 'secret-phrase' } })
    expect(data.crypto.ciphertext).toBeString()
  })

  test('makes Shamir shares as files and opens them without saving anything', async () => {
    const dir = join(process.env.ETHNYM_HOME as string, '..', 'shares')
    const { data: made } = await run(['shamir', 'create', '--shares', '2of3', '--name', 'Test', '--out-dir', dir])
    expect(made.scheme).toBe('Any 2 of the 3 shares restore the wallet.')
    const [one, , three] = made.files as string[]
    expect((await run(['shamir', 'open', one!, three!])).data).toEqual({ address: made.address, account: 1, hidden: false })
    expect((await run(['shamir', 'open', one!])).data).toMatchObject({ code: 'INVALID_INPUT', hint: 'group 1: 1 of 2' })
    expect((await run(['shamir', 'open', join(dir, 'missing.txt')])).data).toMatchObject({ code: 'INVALID_INPUT' })
    expect((await run(['wallet', 'list'])).data.wallets).toEqual([])
  })
})
