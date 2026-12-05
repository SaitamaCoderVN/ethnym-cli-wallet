import { toHex } from 'viem'

type RpcRequest = { id: number; method: string }

/** A local JSON-RPC server that answers eth_chainId and eth_getBalance. */
export function mockRpc({ chainId, wei }: { chainId: number; wei: bigint }) {
  const reply = ({ id, method }: RpcRequest) => {
    if (method === 'eth_chainId') return { jsonrpc: '2.0', id, result: toHex(chainId) }
    if (method === 'eth_getBalance') return { jsonrpc: '2.0', id, result: toHex(wei) }
    return { jsonrpc: '2.0', id, error: { code: -32601, message: `method ${method} not mocked` } }
  }
  const server = Bun.serve({
    port: 0,
    async fetch(req) {
      const body = (await req.json()) as RpcRequest | RpcRequest[]
      return Response.json(Array.isArray(body) ? body.map(reply) : reply(body))
    },
  })
  return { url: server.url.href, stop: () => server.stop(true) }
}

export const VITALIK = '0xd8dA6BF26964aF9D7eEd9e03E53415D37aA96045'

export const ANVIL_PHRASE = 'test test test test test test test test test test test junk'
/** The Anvil phrase's first three accounts. */
export const ANVIL = [
  '0xf39Fd6e51aad88F6F4ce6aB8827279cffFb92266',
  '0x70997970C51812dc3A010C7d01b50e0d17dc79C8',
  '0x3C44CdDdB6a900fa2b585dd299e03d12FA4293BC',
] as const
/** The private key of ANVIL[1]. */
export const ANVIL_KEY_1 = '0x59c6995e998f97a5a0044966f0945389dc9e86dae88c7a8412f4603b6b78690d'

/**
 * Points ethnym at a fresh, empty home folder for each test, so tests never
 * read or write the real ~/.ethnym, with no terminal attached. Call at the top of a test file.
 */
export function useTempHome() {
  const { beforeAll, afterAll, beforeEach, afterEach } = require('bun:test') as typeof import('bun:test')
  const { mkdtempSync, rmSync } = require('node:fs') as typeof import('node:fs')
  const { tmpdir } = require('node:os') as typeof import('node:os')
  const { join } = require('node:path') as typeof import('node:path')
  let home = ''
  // No terminal on either end, as for an agent: nothing may prompt, even when `bun test` runs in one.
  const tty = { stdin: process.stdin.isTTY, stdout: process.stdout.isTTY }
  beforeAll(() => {
    process.stdin.isTTY = false
    process.stdout.isTTY = false
  })
  afterAll(() => {
    process.stdin.isTTY = tty.stdin
    process.stdout.isTTY = tty.stdout
  })
  beforeEach(() => {
    home = mkdtempSync(join(tmpdir(), 'ethnym-test-'))
    process.env.ETHNYM_HOME = join(home, 'home')
  })
  afterEach(() => {
    ;(require('../src/lib/store') as typeof import('../src/lib/store')).closeDatabase()
    rmSync(home, { recursive: true, force: true })
    delete process.env.ETHNYM_HOME
    delete process.env.ETHNYM_PASSWORD
  })
  return { path: () => process.env.ETHNYM_HOME as string }
}
