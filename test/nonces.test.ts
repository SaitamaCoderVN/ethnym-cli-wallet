import { describe, expect, test } from 'bun:test'
import { writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { parseEther } from 'viem'
import { releaseNonce, sentNonce, takeNonce } from '../src/lib/nonces'
import { writeDoc } from '../src/lib/store'
import { importSecretWallet } from '../src/lib/wallets'
import { ANVIL, ANVIL_PHRASE, SLOW_TEST_MS, useTempHome, VITALIK } from './helpers'
import { mockChain } from './mock-chain'

const home = useTempHome()

/** A src/lib file's path, for a script to import. */
const lib = (file: string) => JSON.stringify(join(import.meta.dir, '..', 'src', 'lib', file))

/** A process that has ended: its pid is free. */
async function endedPid(): Promise<number> {
  const child = Bun.spawn([process.execPath, '-e', ''])
  await child.exited
  return child.pid
}

describe('taking nonces', () => {
  test('transactions signed at once from one account take one nonce each; other accounts and chains are apart', () => {
    expect([takeNonce(1, ANVIL[0], 4), takeNonce(1, ANVIL[0], 4), takeNonce(1, ANVIL[0], 4)]).toEqual([4, 5, 6])
    expect(takeNonce(1, ANVIL[1], 4)).toBe(4)
    expect(takeNonce(8453, ANVIL[0], 4)).toBe(4)
  })

  test('a nonce given back is taken again; once the network counts past a nonce, it is free', () => {
    expect(takeNonce(1, ANVIL[0], 0)).toBe(0)
    expect(takeNonce(1, ANVIL[0], 0)).toBe(1)
    releaseNonce(1, ANVIL[0], 0)
    expect(takeNonce(1, ANVIL[0], 0)).toBe(0)
    expect(takeNonce(1, ANVIL[0], 2)).toBe(2)
  })

  test("a process that ended while signing holds nothing, but a sent transaction's nonce stays taken for a minute", async () => {
    const pid = await endedPid()
    const now = Date.now()
    writeDoc('nonces', { [`1:${ANVIL[0].toLowerCase()}`]: [{ nonce: 3, pid, at: now }] })
    expect(takeNonce(1, ANVIL[0], 3, now)).toBe(3)

    writeDoc('nonces', { [`1:${ANVIL[0].toLowerCase()}`]: [{ nonce: 3, pid, at: now, sent: true }] })
    expect(takeNonce(1, ANVIL[0], 3, now)).toBe(4)
    expect(takeNonce(1, ANVIL[0], 3, now + 61_000)).toBe(3)
  })

  test('another process still signing holds its nonce', async () => {
    const signing = Bun.spawn([process.execPath, '-e', 'await Bun.sleep(60_000)'])
    try {
      writeDoc('nonces', { [`1:${ANVIL[0].toLowerCase()}`]: [{ nonce: 7, pid: signing.pid, at: Date.now() }] })
      expect(takeNonce(1, ANVIL[0], 7)).toBe(8)
      // Ten minutes is long enough for any confirmation.
      expect(takeNonce(1, ANVIL[0], 7, Date.now() + 11 * 60_000)).toBe(7)
    } finally {
      signing.kill()
      await signing.exited
    }
  })

  test("a sent nonce stays taken after its process ends; giving back only frees this process's", async () => {
    expect(takeNonce(1, ANVIL[0], 0)).toBe(0)
    sentNonce(1, ANVIL[0], 0)
    const pid = await endedPid()
    writeDoc('nonces', { [`1:${ANVIL[0].toLowerCase()}`]: [{ nonce: 0, pid, at: Date.now(), sent: true }] })
    releaseNonce(1, ANVIL[0], 0)
    expect(takeNonce(1, ANVIL[0], 0)).toBe(1)
  })
})

test('sends from several processes at once each take their own nonce, and all reach the network', async () => {
  await importSecretWallet({ secret: ANVIL_PHRASE, name: 'Anvil', password: 'pw' })
  const chain = mockChain({ balances: { [ANVIL[0]]: parseEther('1') }, mempool: true })
  const dir = join(home.path(), '..')
  // Each prepares its send (reading nonce 0), then waits until all three have,
  // as sends started a moment apart would: only then do they sign and send.
  const script = join(dir, 'sender.ts')
  writeFileSync(
    script,
    `import { existsSync, writeFileSync } from 'node:fs'
import { executeSend, prepareSend } from ${lib('send.ts')}
import { resolveWallet } from ${lib('wallets.ts')}
const [n, amount] = process.argv.slice(2)
const { wallet } = await resolveWallet()
const prepared = await prepareSend({ wallet, chain: 'ethereum', rpcUrl: ${JSON.stringify(chain.url)}, to: ${JSON.stringify(VITALIK)}, asset: { kind: 'native' }, amount })
writeFileSync(${JSON.stringify(dir)} + '/ready-' + n, String(prepared.transaction.nonce))
while (![0, 1, 2].every((i) => existsSync(${JSON.stringify(dir)} + '/ready-' + i))) await Bun.sleep(10)
await executeSend(prepared, {}, { wait: false })`,
  )
  try {
    const env = { ...process.env, ETHNYM_PASSWORD: 'pw' }
    const senders = ['0.1', '0.2', '0.3'].map((amount, n) => Bun.spawn([process.execPath, script, String(n), amount], { env, stderr: 'pipe' }))
    const codes = await Promise.all(senders.map((s) => s.exited))
    const errors = await Promise.all(senders.map((s) => new Response(s.stderr).text()))
    expect({ codes, errors: errors.filter(Boolean) }).toEqual({ codes: [0, 0, 0], errors: [] })
    expect(chain.sent.map((t) => t.nonce).toSorted((a, b) => a - b)).toEqual([0, 1, 2])
    expect(chain.mempoolHashes()).toHaveLength(3)
  } finally {
    await chain.stop()
  }
}, SLOW_TEST_MS)
