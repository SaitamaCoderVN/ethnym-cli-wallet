import { afterEach, describe, expect, test } from 'bun:test'
import { z } from 'incur'
import { toHex } from 'viem'
import { base } from 'viem/chains'
import cli from '../src/cli'
import { getBalance } from '../src/lib/balance'
import {
  describeFreeAllowance,
  freeAllowanceFor,
  freeAllowances,
  noteResponse,
  resetRpcUsageMemory,
  saveRpcUsage,
} from '../src/lib/rpc-usage'
import { readDoc, writeDoc } from '../src/lib/store'
import { parseJson, useTempHome, VITALIK, walletError } from './helpers'

const home = useTempHome()
afterEach(() => resetRpcUsageMemory())

type RpcRequest = { id: number; method: string }

/** The stand-in's answer to a JSON-RPC call: Base's chain id, and a balance of 7 wei. */
function reply({ id, method }: RpcRequest) {
  if (method === 'eth_chainId') return { jsonrpc: '2.0', id, result: toHex(base.id) }
  if (method === 'eth_getBalance') return { jsonrpc: '2.0', id, result: toHex(7n) }
  return { jsonrpc: '2.0', id, error: { code: -32601, message: `method ${method} not mocked` } }
}

/**
 * A stand-in for zxstim-rpc's keyless route: counts each JSON-RPC call against
 * a daily allowance and says what's left in X-Free-Remaining. With `refuse`,
 * answers every request with that budget's 429, the way the server does.
 */
function freeTierRpc({ limit = 10_000, used = 0, refuse }: { limit?: number; used?: number; refuse?: 'day' | 'minute' } = {}) {
  let spent = used
  let requests = 0
  const server = Bun.serve({
    port: 0,
    async fetch(req) {
      requests++
      const body = (await req.json()) as RpcRequest | RpcRequest[]
      const calls = Array.isArray(body) ? body.length : 1
      if (refuse) {
        const message = refuse === 'day' ? 'daily free allowance used up; use an API key for more' : 'rate limited'
        return Response.json(
          { jsonrpc: '2.0', id: null, error: { code: -32005, message } },
          { status: 429, headers: { 'retry-after': refuse === 'day' ? '30000' : '20', 'x-free-remaining': String(limit - spent), 'x-free-limit': String(limit) } },
        )
      }
      spent += calls
      return Response.json(Array.isArray(body) ? body.map(reply) : reply(body), {
        headers: { 'x-free-remaining': String(limit - spent), 'x-free-limit': String(limit) },
      })
    },
  })
  return { url: `${server.url.href}rpc/base`, spent: () => spent, requests: () => requests, stop: () => server.stop(true) }
}

const NOON = Date.parse('2026-12-06T12:00:00Z')

describe('the free allowance', () => {
  test("is read from the RPC's answers, with no request of its own", async () => {
    const rpc = freeTierRpc({ used: 1_000 })
    try {
      await getBalance({ target: VITALIK, chain: 'base', rpcUrl: rpc.url })
      const requests = rpc.requests()
      const [allowance] = freeAllowances()
      expect(allowance).toMatchObject({ host: new URL(rpc.url).host, remaining: 10_000 - rpc.spent(), limit: 10_000, refused: null })
      expect(allowance!.remaining).toBeLessThan(9_000)
      expect(rpc.requests()).toBe(requests)
    } finally {
      await rpc.stop()
    }
  })

  test('an RPC without the headers is left alone', async () => {
    const response = new Response('{}', { headers: { 'content-type': 'application/json' } })
    expect(await noteResponse('https://example.com/rpc', response)).toBe(response)
    expect(freeAllowances()).toEqual([])
  })

  test('is saved once, and another process reads it', async () => {
    await noteResponse('https://rpc.zxstim.com/rpc/base', new Response('[]', { headers: { 'x-free-remaining': '9000', 'x-free-limit': '10000' } }), NOON)
    expect(readDoc('rpc-usage', null)).toBeNull()
    saveRpcUsage(NOON)
    resetRpcUsageMemory()
    expect(freeAllowanceFor('https://rpc.zxstim.com/rpc/ethereum', NOON + 60_000)).toMatchObject({
      host: 'rpc.zxstim.com',
      remaining: 9000,
      asOf: '2026-12-06T12:00:00.000Z',
      resetsAt: '2026-12-07T00:00:00.000Z',
    })
  })

  test('keeps the newest answer when another ethnym saved one too', async () => {
    writeDoc('rpc-usage', { free: { 'rpc.zxstim.com': { remaining: 8000, limit: 10000, seenAt: NOON + 1000 } } })
    await noteResponse('https://rpc.zxstim.com/rpc/base', new Response('[]', { headers: { 'x-free-remaining': '9000', 'x-free-limit': '10000' } }), NOON)
    saveRpcUsage(NOON)
    expect(freeAllowanceFor('https://rpc.zxstim.com/rpc/base', NOON + 2000)?.remaining).toBe(8000)
  })

  test('is full again after 00:00 UTC', async () => {
    await noteResponse('https://rpc.zxstim.com/rpc/base', new Response('[]', { headers: { 'x-free-remaining': '12', 'x-free-limit': '10000' } }), NOON)
    const tomorrow = Date.parse('2026-12-07T03:00:00Z')
    expect(freeAllowanceFor('https://rpc.zxstim.com/rpc/base', tomorrow)).toMatchObject({ remaining: 10000, asOf: '2026-12-07T00:00:00.000Z', refused: null })
    expect(describeFreeAllowance(freeAllowanceFor('https://rpc.zxstim.com/rpc/base', tomorrow)!, tomorrow)).toBe(
      '10,000 of 10,000 free calls left today (it reset at 00:00 UTC). Resets at 00:00 UTC, in 21 h 0 min.',
    )
  })

  test('is saved only into the home it was seen for', async () => {
    await noteResponse('https://rpc.zxstim.com/rpc/base', new Response('[]', { headers: { 'x-free-remaining': '9000', 'x-free-limit': '10000' } }), NOON)
    const seenFor = home.path()
    process.env.ETHNYM_HOME = `${seenFor}-other`
    try {
      saveRpcUsage(NOON)
      expect(readDoc('rpc-usage', null)).toBeNull()
    } finally {
      process.env.ETHNYM_HOME = seenFor
    }
  })
})

describe('when the RPC refuses', () => {
  test("the day's refusal fails fast with the server's words, instead of waiting for midnight", async () => {
    const rpc = freeTierRpc({ used: 10_000, refuse: 'day' })
    try {
      const started = Date.now()
      const error = await walletError(getBalance({ target: VITALIK, chain: 'base', rpcUrl: rpc.url }))
      expect(Date.now() - started).toBeLessThan(5_000)
      expect(error.code).toBe('RPC_ERROR')
      expect(error.hint).toContain('daily free allowance used up')
      expect(error.hint).toContain('ethnym rpc usage')
      expect(freeAllowanceFor(rpc.url)).toMatchObject({ remaining: 0, refused: 'daily free allowance used up; use an API key for more' })
    } finally {
      await rpc.stop()
    }
  })

  test("the per-minute refusal keeps its Retry-After, so viem waits for the next minute", async () => {
    const refusal = new Response(JSON.stringify({ jsonrpc: '2.0', id: null, error: { code: -32005, message: 'rate limited' } }), {
      status: 429,
      headers: { 'retry-after': '20', 'x-free-remaining': '9800', 'x-free-limit': '10000' },
    })
    const handedOn = await noteResponse('https://rpc.zxstim.com/rpc/base', refusal, NOON)
    expect(handedOn.headers.get('retry-after')).toBe('20')
    expect(await handedOn.json()).toMatchObject({ error: { message: 'rate limited' } })
    expect(freeAllowanceFor('https://rpc.zxstim.com/rpc/base', NOON + 5_000)?.refused).toBe('rate limited')
    // Once the minute is over, it isn't refusing any more.
    expect(freeAllowanceFor('https://rpc.zxstim.com/rpc/base', NOON + 21_000)?.refused).toBeNull()
  })
})

describe('ethnym rpc usage', () => {
  test('prints the allowance as JSON', async () => {
    const rpc = freeTierRpc({ used: 500 })
    try {
      await getBalance({ target: VITALIK, chain: 'base', rpcUrl: rpc.url })
      let stdout = ''
      await cli.serve(['rpc', 'usage', '--json'], { stdout: (s) => (stdout += s), exit: () => {} })
      const { allowances } = parseJson(stdout, z.object({ allowances: z.array(z.unknown()) }))
      expect(allowances).toHaveLength(1)
      expect(allowances[0]).toMatchObject({ host: new URL(rpc.url).host, remaining: 10_000 - rpc.spent(), limit: 10_000, refused: null })
    } finally {
      await rpc.stop()
    }
  })
})
