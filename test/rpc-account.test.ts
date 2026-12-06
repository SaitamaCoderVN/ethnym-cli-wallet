import { afterAll, afterEach, beforeAll, describe, expect, test } from 'bun:test'
import { z } from 'incur'
import { type Hex, keccak256, parseEther, parseSignature, serializeSignature, toHex } from 'viem'
import { privateKeyToAccount } from 'viem/accounts'
import { base } from 'viem/chains'
import cli from '../src/cli'
import { getBalance } from '../src/lib/balance'
import { type ChainName, defaultRpcUrl, setRpcServer } from '../src/lib/chains'
import { setPollingInterval } from '../src/lib/network'
import {
  ACCOUNT_MESSAGE,
  accountIdOf,
  accountSecretOf,
  apiKeyOf,
  checkCredits,
  memoOf,
  newKey,
  rpcAccount,
  signIn,
  signOut,
  viewKeyOf,
} from '../src/lib/rpc-account'
import { executePayment, type PayToken, preparePayment, RPC_PAY, setConfirmWaitScale } from '../src/lib/rpc-pay'
import { creditsSeen, freeAllowanceFor, keyHashOf, rememberCredits, resetRpcUsageMemory } from '../src/lib/rpc-usage'
import { withProgress } from '../src/lib/progress'
import { rpcUrlFor } from '../src/lib/settings-store'
import { importSecretWallet, resolveWallet } from '../src/lib/wallets'
import { ANVIL, ANVIL_PHRASE, errorCode, parseJson, SLOW_TEST_MS, useTempHome, VITALIK, walletError } from './helpers'
import { mockChain } from './mock-chain'

useTempHome()
beforeAll(() => {
  setPollingInterval(20)
  setConfirmWaitScale(0)
})
afterAll(() => {
  setPollingInterval(undefined)
  setConfirmWaitScale(null)
})
afterEach(() => {
  setRpcServer(null)
  resetRpcUsageMemory()
})

const ANVIL_KEY_0 = '0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80'
const SECRET_11: Hex = `0x${'11'.repeat(32)}`
const BASE_USDC = '0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913'

/** The stand-in's answer to a JSON-RPC call: Base's chain id, and 5 for anything else. */
const reply = ({ id, method }: { id: number; method: string }) =>
  method === 'eth_chainId' ? { jsonrpc: '2.0', id, result: toHex(base.id) } : { jsonrpc: '2.0', id, result: toHex(5n) }

/**
 * A stand-in for zxstim-rpc: its /v1 account API (keys by hash, revoked keys
 * stay revoked) and the paid route, which spends a credit per call, says
 * what's left in X-Credits-Remaining, and answers 402 when there's none;
 * and the free route, which says how many free calls are left.
 */
function mockRpcServer({ credits = 0 }: { credits?: number } = {}) {
  const keys = new Map<string, { account: string; revoked: boolean }>()
  let balance = credits
  const seen: string[] = []
  let free = 0
  /** Balance reads that answer with an old balance, as the server does within 30 s of its last look for payments. */
  let stale: { left: number; value: number } | undefined
  const server = Bun.serve({
    port: 0,
    async fetch(req) {
      const url = new URL(req.url)
      seen.push(`${req.method} ${url.pathname}`)
      const auth = req.headers.get('authorization') ?? ''
      if (url.pathname === '/v1/account/keys' && req.method === 'POST') {
        const accountId = accountIdOf(auth.replace(/^Account /, '') as Hex)
        const { key } = (await req.json()) as { key: Hex }
        const known = keys.get(keccak256(key))
        if (known?.revoked) return Response.json({ error: 'key was revoked; derive a new one' }, { status: 409 })
        if (known && known.account !== accountId) return Response.json({ error: 'key belongs to another account' }, { status: 409 })
        if (known) return Response.json({ status: 'exists' })
        keys.set(keccak256(key), { account: accountId, revoked: false })
        return Response.json({ status: 'created' }, { status: 201 })
      }
      const revoke = /^\/v1\/account\/keys\/(0x[0-9a-f]{64})$/.exec(url.pathname)
      if (revoke && req.method === 'DELETE') {
        const known = keys.get(revoke[1]!)
        if (!known || known.revoked || known.account !== accountIdOf(auth.replace(/^Account /, '') as Hex)) {
          return Response.json({ error: 'no such key on this account' }, { status: 404 })
        }
        known.revoked = true
        return new Response(null, { status: 204 })
      }
      if (url.pathname === '/v1/account' && req.method === 'GET') {
        const known = keys.get(keccak256(auth.replace(/^Bearer /, '') as Hex))
        if (!known || known.revoked) return Response.json({ error: 'missing or unknown api key' }, { status: 401 })
        if (stale && stale.left > 0) {
          stale.left--
          return Response.json({ credits: stale.value })
        }
        return Response.json({ credits: balance })
      }
      const paid = /^\/rpc\/[a-z-]+\/(0x[0-9a-f]{64})$/.exec(url.pathname)
      if (paid) {
        const known = keys.get(keccak256(paid[1] as Hex))
        if (!known || known.revoked) return Response.json({ jsonrpc: '2.0', id: null, error: { code: -32001, message: 'unknown api key' } }, { status: 401 })
        const body = (await req.json()) as { id: number; method: string } | { id: number; method: string }[]
        const calls = Array.isArray(body) ? body.length : 1
        if (balance < calls) return Response.json({ jsonrpc: '2.0', id: null, error: { code: -32002, message: 'out of credits' } }, { status: 402 })
        balance -= calls
        return Response.json(Array.isArray(body) ? body.map(reply) : reply(body), { headers: { 'x-credits-remaining': String(balance) } })
      }
      if (/^\/rpc\/[a-z-]+$/.test(url.pathname)) {
        free++
        const body = (await req.json()) as { id: number; method: string } | { id: number; method: string }[]
        return Response.json(Array.isArray(body) ? body.map(reply) : reply(body), { headers: { 'x-free-remaining': String(10_000 - free), 'x-free-limit': '10000' } })
      }
      return new Response('not found', { status: 404 })
    },
  })
  setRpcServer(server.url.href)
  return { keys, seen, setCredits: (n: number) => (balance = n), credits: () => balance, freeCalls: () => free, staleReads: (n: number) => (stale = { left: n, value: balance }), stop: () => server.stop(true) }
}

/** Runs the CLI in-process, and returns what it prints. */
async function run(argv: string[]) {
  let stdout = ''
  await cli.serve(argv, { stdout: (s) => (stdout += s), exit: () => {} })
  return stdout
}

async function anvilWallet() {
  await importSecretWallet({ secret: ANVIL_PHRASE, name: 'Anvil', password: 'pw' })
  process.env.ETHNYM_PASSWORD = 'pw'
  return (await resolveWallet()).wallet
}

describe('the account rule', () => {
  test("matches zxstim-rpc's memo vectors (rpc-pay-contracts README)", () => {
    const view = viewKeyOf(SECRET_11)
    expect(view).toBe('0x1cdf374baadd05bb90fcae2a504ad851382abcdfd94f5aaf1386c6c7471aef0a')
    expect(memoOf(view, 1, 0)).toBe('0x5e9642ccd51a3646fc92804d8dfb206c99fbbb89987aff9adeddf84f2b6f885b')
    expect(memoOf(view, 8453, 0)).toBe('0x54a73d6891420ecadbdea4efc913a009346bdd63106434bb5f0e691c8f2fafb7')
    expect(memoOf(view, 42161, 0)).toBe('0x903fb0a3dbac7fbebb4192145ba44151c649d808f0368055787ffa384cf3f1b5')
    expect(memoOf(view, 11155111, 1)).toBe('0xa0fa9baf5150828a23254e61828038f23215806476391ddb1dc6a0845d1224c0')
  })

  // The vectors other wallets check their implementation against.
  test("derives Anvil's first account the same way every time", async () => {
    const signature = await privateKeyToAccount(ANVIL_KEY_0).signMessage({ message: ACCOUNT_MESSAGE })
    expect(signature).toBe(
      '0xfcea15ef6c504204654de0f03f262d9eb031df9b4912bd3f8f0f94150406ce0d26d2332d3eff5364706f13bfc730ae2caddcab46192a5538163ea418cf736c0a1b',
    )
    const secret = accountSecretOf(signature)
    expect(secret).toBe('0xab1018a91535019ecf27fe98c9a04af87ab4f8cbcc2bc1975997963545087682')
    expect(accountIdOf(secret)).toBe('0x7663da2e734c873e169df56d8b53429ca1e2e155501d2eb244f548d1c7b69ed2')
    expect(apiKeyOf(secret, 0)).toBe('0xf8045c35e936dc5f544b104abc046a7c15c285c705c982781fb6937e426ec206')
    expect(apiKeyOf(secret, 1)).toBe('0x126703df80815cbc88adc0016be1e6f442d56303b94a7f7b13a9694a2f274f0b')
    expect(viewKeyOf(secret)).toBe('0xf0d4ee8c0142c343d7b75456d25cb1e9a43ee9e8983c6e4a1288e9e59f6521af')
    expect(memoOf(viewKeyOf(secret), 8453, 0)).toBe('0x3a750b0d0e4cb0f3706bb3f7c39a85c37842a234140c26c9fe99226cec16a084')
  })

  test('gives the same secret whatever v a wallet returns, and for the high-s twin', async () => {
    const signature = await privateKeyToAccount(ANVIL_KEY_0).signMessage({ message: ACCOUNT_MESSAGE })
    const { r, s, yParity } = parseSignature(signature)
    const n = 0xfffffffffffffffffffffffffffffffebaaedce6af48a03bbfd25e8cd0364141n
    const compact = serializeSignature({ r, s, yParity }).slice(0, 130) as Hex
    const withV01 = `${compact}${yParity === 1 ? '01' : '00'}` as Hex
    const highS = serializeSignature({ r, s: toHex(n - BigInt(s), { size: 32 }), yParity: yParity === 1 ? 0 : 1 })
    expect(accountSecretOf(withV01)).toBe(accountSecretOf(signature))
    expect(accountSecretOf(highS)).toBe(accountSecretOf(signature))
  })
})

describe('signing in', () => {
  test('registers a key, keeps it, and switches chains to the paid route', async () => {
    const server = mockRpcServer({ credits: 1234 })
    try {
      const wallet = await anvilWallet()
      expect(await rpcUrlFor('base')).toBe(defaultRpcUrl('base'))
      const summary = await signIn(wallet)
      expect(summary).toMatchObject({ address: ANVIL[0], wallet: 'Anvil', keyIndex: 0, accountId: '0x7663da2e734c873e169df56d8b53429ca1e2e155501d2eb244f548d1c7b69ed2' })
      expect(JSON.stringify(summary)).not.toContain(rpcAccount()!.apiKey.slice(2))
      expect(server.keys.size).toBe(1)
      expect(await rpcUrlFor('base')).toBe(`${defaultRpcUrl('base')}/${rpcAccount()!.apiKey}`)
      expect(await checkCredits()).toMatchObject({ remaining: 1234, address: ANVIL[0] })
    } finally {
      await server.stop()
    }
  })

  test('skips keys revoked before, and signing out goes back to the free tier', async () => {
    const server = mockRpcServer()
    try {
      const wallet = await anvilWallet()
      await signIn(wallet)
      const replaced = await newKey()
      expect(replaced.keyIndex).toBe(1)
      expect(server.keys.get(replaced.revoked)?.revoked).toBe(true)
      // Another device signing in with key 0 revoked moves past it.
      await signOut()
      expect(rpcAccount()).toBeUndefined()
      expect(await rpcUrlFor('base')).toBe(defaultRpcUrl('base'))
      expect((await signIn(wallet)).keyIndex).toBe(1)
    } finally {
      await server.stop()
    }
  })

  test('without a signed-in account, credits and payments say how to sign in', async () => {
    const error = await walletError(checkCredits())
    expect(error.code).toBe('NOT_SIGNED_IN')
    expect(error.hint).toContain('ethnym rpc login')
  })

  test('a revoked key reads as KEY_REJECTED', async () => {
    const server = mockRpcServer()
    try {
      await signIn(await anvilWallet())
      for (const key of server.keys.values()) key.revoked = true
      expect(await errorCode(checkCredits())).toBe('KEY_REJECTED')
    } finally {
      await server.stop()
    }
  })
})

describe('the paid route', () => {
  test('spends credits, remembers what X-Credits-Remaining says, and never shows the key; out of credits, the free tier answers', async () => {
    const server = mockRpcServer({ credits: 10 })
    try {
      await signIn(await anvilWallet())
      const { apiKey } = rpcAccount()!
      await getBalance({ target: VITALIK, chain: 'base' })
      expect(creditsSeen(keyHashOf(apiKey))?.remaining).toBe(server.credits())
      expect(server.credits()).toBeLessThan(10)

      expect(server.freeCalls()).toBe(0)

      server.setCredits(0)
      const messages: string[] = []
      const balance = await withProgress((m) => messages.push(m), () => getBalance({ target: VITALIK, chain: 'base' }))
      expect(balance.wei).toBe('5')
      expect(server.freeCalls()).toBeGreaterThan(0)
      expect(messages).toContain('Out of zxstim-rpc credits: using the free tier (`ethnym rpc pay` buys more)…')
      expect(creditsSeen(keyHashOf(apiKey))?.remaining).toBe(0)
      expect(freeAllowanceFor(defaultRpcUrl('base'))?.remaining).toBe(10_000 - server.freeCalls())
      expect(messages.join(' ')).not.toContain(apiKey.slice(2))
    } finally {
      await server.stop()
    }
  })

  test('`ethnym rpc key` refuses without a terminal; `account` and `usage` never show the key', async () => {
    const server = mockRpcServer({ credits: 7 })
    try {
      await signIn(await anvilWallet())
      const { apiKey } = rpcAccount()!
      rememberCredits(keyHashOf(apiKey), 7)
      expect(JSON.parse(await run(['rpc', 'key', '--json']))).toMatchObject({ code: 'TTY_REQUIRED' })
      const account = await run(['rpc', 'account', '--json'])
      expect(JSON.parse(account)).toMatchObject({ account: { address: ANVIL[0], credits: { remaining: 7 } } })
      const usage = await run(['rpc', 'usage', '--json'])
      expect(JSON.parse(usage)).toMatchObject({ credits: { remaining: 7 } })
      const settings = await run(['settings', 'show', '--json'])
      expect(parseJson(settings, z.object({ rpcs: z.array(z.looseObject({ chain: z.string() })) })).rpcs.find((r) => r.chain === 'base')).toMatchObject({ paid: true, custom: false })
      for (const out of [account, usage, settings]) expect(out).not.toContain(apiKey.slice(2))
    } finally {
      await server.stop()
    }
  })
})

async function payingSetup(eth = parseEther('1')) {
  const server = mockRpcServer()
  const chain = mockChain({
    chainId: base.id,
    rpcPay: true,
    balances: { [ANVIL[0]]: eth },
    tokens: { [BASE_USDC]: { name: 'USD Coin', symbol: 'USDC', decimals: 6, balances: { [ANVIL[0]]: 20_000_000n } } },
  })
  const wallet = await anvilWallet()
  await signIn(wallet)
  const { viewKey, apiKey } = rpcAccount()!
  const done = async () => {
    await server.stop()
    await chain.stop()
  }
  return { server, chain, wallet, viewKey, apiKey, done }
}

describe('paying', () => {
  test("pays ETH with the account's next memo, and reads the balance once the server counts it", async () => {
    const { server, chain, wallet, viewKey, apiKey, done } = await payingSetup()
    try {
      rememberCredits(keyHashOf(apiKey), 0)
      const prepared = await preparePayment({ payer: wallet, chain: 'base', token: 'ETH', amount: '0.005', rpcUrl: chain.url })
      expect(prepared).toMatchObject({ memoIndex: 0, memo: memoOf(viewKey, base.id, 0), steps: [{ kind: 'pay' }], credits: null })
      expect(prepared.lines.join('\n')).toContain(`RpcPay ${RPC_PAY} on base`)
      expect(prepared.lines.join('\n')).toContain("zxstim-rpc counts it 20 s after it's mined on base")
      server.setCredits(31_000)
      const result = await executePayment(prepared)
      expect(result).toMatchObject({ status: 'success', approvals: [], credited: true, credits: { remaining: 31_000 } })
      expect(result.note).toContain('36 s after it\'s mined on Ethereum, 20 s on Base, 5 s on Arbitrum')
      expect(chain.rpcPayment(memoOf(viewKey, base.id, 0))).toMatchObject({ amount: parseEther('0.005') })

      // The next payment takes the next memo.
      const next = await preparePayment({ payer: wallet, chain: 'base', token: 'ETH', amount: '0.001', rpcUrl: chain.url })
      expect(next.memoIndex).toBe(1)
    } finally {
      await done()
    }
  })

  test("reads the balance again 30 s later when the first read didn't look for payments yet", async () => {
    const { server, chain, wallet, apiKey, done } = await payingSetup()
    try {
      rememberCredits(keyHashOf(apiKey), 0)
      server.staleReads(1)
      server.setCredits(30_000)
      const prepared = await preparePayment({ payer: wallet, chain: 'base', token: 'ETH', amount: '0.001', rpcUrl: chain.url })
      const messages: string[] = []
      const result = await withProgress((m) => messages.push(m), () => executePayment(prepared))
      expect(messages).toContain('Not counted yet: zxstim-rpc looks for payments at most once every 30 s. Asking again in 30 s…')
      expect(result).toMatchObject({ credited: true, credits: { remaining: 30_000 } })

      // Still not there after both reads: says so, and what to do.
      server.staleReads(2)
      const next = await preparePayment({ payer: wallet, chain: 'base', token: 'ETH', amount: '0.001', rpcUrl: chain.url })
      server.setCredits(60_000)
      const late = await executePayment(next)
      expect(late.credited).toBe(false)
      expect(late.note).toStartWith("Not credited yet, after base's 20 s wait and another look 30 s later.")
    } finally {
      await done()
    }
  }, SLOW_TEST_MS)

  test('pays USDC: approves RpcPay first, then pays', async () => {
    const { chain, wallet, viewKey, done } = await payingSetup()
    try {
      const prepared = await preparePayment({ payer: wallet, chain: 'base', token: 'USDC', amount: '5', rpcUrl: chain.url })
      expect(prepared.steps).toEqual([{ kind: 'approve', amount: 5_000_000n }, { kind: 'pay' }])
      expect(prepared.credits).toBe(50_000)
      const result = await executePayment(prepared, {}, { wait: false })
      expect(result.approvals).toHaveLength(1)
      expect(result.note).toStartWith('Not waited for.')
      // Not waited for, but mined at once by the stand-in chain.
      expect(chain.rpcPayment(memoOf(viewKey, base.id, 0))).toMatchObject({ amount: 5_000_000n })
      expect(chain.tokenBalanceOf(BASE_USDC, ANVIL[0])).toBe(15_000_000n)
      expect(chain.allowanceOf(BASE_USDC, ANVIL[0], RPC_PAY)).toBe(0n)
    } finally {
      await done()
    }
  })

  test.each([
    ['an amount that is not a tier', { token: 'ETH', amount: '0.003', chain: 'base' }, 'INVALID_INPUT'],
    ['a token the chain does not take', { token: 'USDT', amount: '5', chain: 'base' }, 'INVALID_INPUT'],
    ['a testnet', { token: 'ETH', amount: '0.005', chain: 'sepolia' }, 'INVALID_INPUT'],
    ['more USDC than the wallet has', { token: 'USDC', amount: '50', chain: 'base' }, 'INSUFFICIENT_FUNDS'],
    ['more ETH than the wallet has', { token: 'ETH', amount: '0.05', chain: 'base', eth: parseEther('0.01') }, 'INSUFFICIENT_FUNDS'],
  ] as const)('refuses %s before signing anything', async (_, { eth, ...input }: { token: PayToken; amount: string; chain: ChainName; eth?: bigint }, code) => {
    const { chain, wallet, done } = await payingSetup(eth)
    try {
      expect(await errorCode(preparePayment({ payer: wallet, rpcUrl: chain.url, ...input }))).toBe(code)
      expect(chain.sent).toHaveLength(0)
    } finally {
      await done()
    }
  })
})
