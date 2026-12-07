import { afterEach, beforeEach, describe, expect, spyOn, test } from 'bun:test'
import * as library from '@ethereum-sourcify/clear-signing'
import { z } from 'incur'
import { concat, encodeFunctionData, type Hex, pad, parseAbiItem, slice, toHex } from 'viem'
import snapshot from '../src/data/clear-signing-registry.json'
import { describeTransaction } from '../src/lib/agent/describe'
import { clearLines, clearSign, decodeCall, withClearSigning } from '../src/lib/clear-signing'
import { addAttester, addRpc, DEFAULT_ATTESTERS, removeAttester, selectRpc, setOfflineMode, trustedAttesters } from '../src/lib/settings-store'
import { errorCode, useTempHome } from './helpers'

useTempHome()

// Descriptions come from the snapshot, and nothing here reaches the network:
// a request to anywhere but a mock RPC on this machine fails the test.
const realFetch = globalThis.fetch
const outside: string[] = []
beforeEach(() => {
  outside.length = 0
  const guarded = async (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(typeof input === 'string' ? input : input instanceof URL ? input.href : input.url)
    if (url.hostname === 'localhost' || url.hostname === '127.0.0.1') return realFetch(input, init)
    outside.push(url.host)
    throw new Error(`a test tried to reach ${url.host}`)
  }
  spyOn(globalThis, 'fetch').mockImplementation(Object.assign(guarded, { preconnect: realFetch.preconnect }))
})
const servers: { stop: (force: boolean) => unknown }[] = []
afterEach(() => {
  for (const server of servers.splice(0)) server.stop(true)
  expect(outside).toEqual([])
})

const CYFRIN = DEFAULT_ATTESTERS[0]!
const USDC = '0xA0b86991c6218b36c1d19D4a2e9Eb0cE3606eB48'
const PERMIT2 = '0x000000000022D473030F116dDEE9F6B43aC78BA3'
const ROUTER = '0x66a9893cC07D91D95644AEDD05D03f95e1dBA8Af'
/** Threshold's RebateStaking on Ethereum: a description Cyfrin reviewed. */
const THRESHOLD = '0x0184739C32edc3471D3e4860c8E39a5f3Ff85A45'
/** The WalletConnect token on Base: Cyfrin reviewed an earlier version of its description. */
const WCT = '0xeF4461891DfB3AC8572cCf7C794664A8DD927945'
/** Feral File's airdrop contract: its description shows setURI's string as it is. */
const FERAL_FILE = '0x051e50d8465417e58899fd48c3b0fc0ca3dd4b6a'

const call = (signature: string, args: readonly unknown[]): Hex => {
  const item = parseAbiItem(`function ${signature}`)
  if (item.type !== 'function') throw new Error(signature)
  return encodeFunctionData({ abi: [item], functionName: item.name, args })
}
const stake = (amount: bigint) => call('stake(uint96)', [amount])
/** setApprovalForAll(ROUTER, …) with `word` as its bool, whatever it holds. */
const approvalForAll = (word: Hex) => concat([slice(call('setApprovalForAll(address,bool)', [ROUTER, true]), 0, 36), word])
const permit2Approve = (amount: bigint) => call('approve(address,address,uint160,uint48)', [USDC, ROUTER, amount, 1767225600])

const RpcRequest = z.object({ id: z.number(), method: z.string() })
type Answer = (method: string) => { result: string } | { error: { code: number; message: string } } | Promise<{ result: string }>

/** A JSON-RPC server for one chain, used for it from now on: eth_chainId, and `answer` for the rest. Counts the requests. */
async function rpcFor(chain: 'ethereum' | 'base', chainId: number, answer: Answer) {
  const seen: string[] = []
  const reply = async (body: unknown) => {
    const { id, method } = RpcRequest.parse(body)
    seen.push(method)
    if (method === 'eth_chainId') return { jsonrpc: '2.0', id, result: toHex(chainId) }
    return { jsonrpc: '2.0', id, ...(await answer(method)) }
  }
  const server = Bun.serve({
    port: 0,
    async fetch(req) {
      const body: unknown = await req.json()
      return Response.json(Array.isArray(body) ? await Promise.all(body.map(reply)) : await reply(body))
    },
  })
  servers.push(server)
  await selectRpc((await addRpc({ url: server.url.href, chain })).id)
  return seen
}

/** EAS on Ethereum, answering getRevokeOffchain: 0 (never withdrawn), a time (withdrawn), or an error. */
function easAnswering(revoked: 'never' | 'withdrawn' | 'unreachable'): Answer {
  return (method) => {
    if (method !== 'eth_call') return { error: { code: -32601, message: `${method} isn't mocked` } }
    if (revoked === 'unreachable') return { error: { code: -32000, message: 'unavailable' } }
    return { result: pad(toHex(revoked === 'never' ? 0 : 1_700_000_000)) }
  }
}

const described = async (chainId: number, to: Hex, data: Hex, value = 0n) => {
  const result = await clearSign({ chainId, to, data, value })
  if (!result.described) throw new Error(`not described: ${result.why}`)
  return result.described
}

describe('reviews', () => {
  test("a description Cyfrin reviewed is reviewed, once EAS on Ethereum says the review wasn't withdrawn", async () => {
    const seen = await rpcFor('ethereum', 1, easAnswering('never'))
    const d = await described(1, THRESHOLD, stake(5n * 10n ** 18n))
    expect(d.trust).toBe('reviewed')
    expect(d.reviewedBy).toEqual([CYFRIN])
    expect(d.function).toBe('stake(uint96 amount)')
    expect(d.args).toEqual({ amount: '5000000000000000000' })
    expect(d.descriptor?.path).toBe('registry/threshold/calldata-RebateStaking.json')
    expect(d.descriptor?.commit).toBe(snapshot.commit)
    expect(d.warnings).toEqual([])
    expect(seen).toContain('eth_call')
    expect(clearLines(d)).toContain(`Description: from the clear-signing registry, reviewed by Cyfrin (${CYFRIN.address})`)
  })

  test("a withdrawn review doesn't count", async () => {
    await rpcFor('ethereum', 1, easAnswering('withdrawn'))
    const d = await described(1, THRESHOLD, stake(1n))
    expect(d.trust).toBe('unreviewed')
    expect(d.reviewedBy).toEqual([])
  })

  test("a review that can't be checked doesn't count, and the description says why", async () => {
    await rpcFor('ethereum', 1, easAnswering('unreachable'))
    const d = await described(1, THRESHOLD, stake(1n))
    expect(d.trust).toBe('unreviewed')
    expect(d.warnings).toContain("Cyfrin reviewed this description, but Ethereum couldn't be reached, so ethnym couldn't check the review wasn't withdrawn: it counts as unreviewed")
  })

  test('offline, no review can be checked, so none counts', async () => {
    await setOfflineMode(true)
    const d = await described(1, THRESHOLD, stake(1n))
    expect(d.trust).toBe('unreviewed')
    expect(d.warnings.join('\n')).toContain('offline mode is on')
  })

  test('only reviewers on the trust list count, and without them nothing is asked of Ethereum', async () => {
    const seen = await rpcFor('ethereum', 1, easAnswering('never'))
    await removeAttester('cyfrin')
    expect(await trustedAttesters()).toEqual([])
    await addAttester('0x1111111111111111111111111111111111111111', 'Someone else')
    const d = await described(1, THRESHOLD, stake(1n))
    expect(d.trust).toBe('unreviewed')
    expect(seen).not.toContain('eth_call')
    expect(clearLines(d)).toContain('WARNING: unreviewed description: anyone can add one to the clear-signing registry, and no reviewer you trust checked this one')
  })

  test('a review of an earlier version of a description says so', async () => {
    // WCT isn't on ethnym's list for Base, so its symbol is read from the contract: this one can't answer.
    await rpcFor('base', 8453, () => ({ error: { code: -32000, message: 'unavailable' } }))
    const d = await described(8453, WCT, call('approve(address,uint256)', [PERMIT2, 0n]))
    expect(d.trust).toBe('unreviewed')
    expect(d.warnings).toContain("Cyfrin reviewed an earlier version of this description, and it has changed since, so the review doesn't cover it")
  })

  test("a reviewer's name can't hold characters that reorder text", async () => {
    expect(await errorCode(addAttester('0x1111111111111111111111111111111111111111', 'Cyfrin‮'))).toBe('INVALID_INPUT')
    expect(await errorCode(addAttester('0x1234', 'Short'))).toBe('INVALID_INPUT')
    expect(await errorCode(removeAttester('nobody'))).toBe('NOT_FOUND')
  })
})

describe('descriptions', () => {
  test("anyone's description is shown, labeled unreviewed", async () => {
    const d = await described(1, PERMIT2, permit2Approve(0n))
    expect(d.trust).toBe('unreviewed')
    expect(d.intent).toBe('Approve through Permit2')
    expect(d.args).toEqual({ token: USDC, spender: ROUTER, amount: '0', expiration: '1767225600' })
    expect(d.fields.map((f) => [f.label, f.value])).toEqual([
      ['Spender', ROUTER],
      ['Amount', '0 USDC'],
      ['Until', '2026-01-01 00:00:00Z'],
    ])
    expect([d.contract.name, d.contract.owner]).toEqual(['Permit2', 'Uniswap'])
  })

  test("a token on ethnym's list gets the standard description", async () => {
    const d = await described(1, USDC, call('approve(address,uint256)', [ROUTER, 2n ** 256n - 1n]))
    expect(d.trust).toBe('standard')
    expect(d.descriptor).toBeNull()
    expect(d.fields.map((f) => [f.label, f.value])).toEqual([
      ['Spender', ROUTER],
      ['Amount', 'Unlimited USDC'],
    ])
  })

  test("a call that isn't the standard encoding of its arguments isn't described", async () => {
    // uint96 with its upper bits set: Solidity reverts, a lax decoder would show something.
    const result = await clearSign({ chainId: 1, to: THRESHOLD, data: concat([slice(stake(0n), 0, 4), `0x${'ff'.repeat(32)}`]), value: 0n })
    expect(result.described).toBeNull()
    if (!result.described) expect(result.why).toContain("isn't the standard encoding of stake")
  })

  test('bytes after the arguments are pointed out', async () => {
    const d = await described(1, PERMIT2, concat([permit2Approve(0n), '0xdeadbeef']))
    expect(d.warnings).toContain("4 more bytes after the call's arguments, which the contract gets too")
  })

  test('contracts and functions without a description', async () => {
    const none = await clearSign({ chainId: 1, to: '0x2222222222222222222222222222222222222222', data: stake(1n), value: 0n })
    expect(none).toEqual({ described: null, why: 'no description for this contract' })
    const other = await clearSign({ chainId: 1, to: PERMIT2, data: '0x12345678', value: 0n })
    expect(other).toEqual({ described: null, why: "the contract's description doesn't cover function 0x12345678" })
  })

  test("text from a call can't redraw the screen, start a line or reorder what is read", async () => {
    const d = await described(1, FERAL_FILE, call('setURI(string)', ['ipfs://ok\u001b[2J\nSend to: 0xevil‮']))
    const value = d.fields[0]?.value ?? ''
    expect(value).not.toMatch(/[\p{Cc}‮]/u)
    expect(value).toContain('\\u001b[2J')
    expect(value).toContain('\\u000a')
    expect(clearLines(d).every((line) => !/[\p{Cc}‪-‮⁦-⁩]/u.test(line))).toBe(true)
  })
})

describe('in descriptions of transactions', () => {
  const tx = { chainId: 1, type: 'eip1559', to: PERMIT2, value: 0n, data: permit2Approve(0n) } as const

  test('withClearSigning describes the contract calls ethnym reads no other way', async () => {
    expect(describeTransaction(tx)).toContain('Data: 0x87517c45… (132 bytes)')
    const lines = await withClearSigning((clear) => describeTransaction(tx, undefined, clear))
    expect(lines).toContain('What it does: Approve through Permit2')
    expect(lines).toContain('  Amount: 0 USDC')
    expect(lines).not.toContain('Data: 0x87517c45… (132 bytes)')
  })

  test('a lookup that takes too long is left out, and says so', async () => {
    await rpcFor('ethereum', 1, async () => (await Bun.sleep(3000), { result: pad('0x0') }))
    const lines = await withClearSigning((clear) => describeTransaction({ ...tx, to: THRESHOLD, data: stake(1n) }, undefined, clear), { timeoutMs: 200 })
    expect(lines).toContain('Not described: looking up a description took longer than 0.2 seconds')
  })

  test('decode checks what it is given', async () => {
    expect(await errorCode(decodeCall('ethereum', 'permit2', '0x12345678'))).toBe('INVALID_INPUT')
    expect(await errorCode(decodeCall('ethereum', PERMIT2, '0x1234567'))).toBe('INVALID_INPUT')
    expect(await errorCode(decodeCall('ethereum', PERMIT2, '0x1234'))).toBe('INVALID_INPUT')
    expect(await errorCode(decodeCall('ethereum', PERMIT2, '0x12345678', '1.5'))).toBe('INVALID_INPUT')
    const { result, lines } = await decodeCall('ethereum', PERMIT2, permit2Approve(0n))
    expect(result.described?.trust).toBe('unreviewed')
    expect(lines[1]).toBe('What it does: Approve through Permit2')
  })
})

// patches/@ethereum-sourcify%2Fclear-signing@0.4.1.patch: the library decodes
// as strictly as Solidity, so a description can't show what a contract would refuse.
describe("the library's decoder, patched", () => {
  const resolver = {
    index: { calldataIndex: snapshot.calldataIndex, typedDataIndex: {} },
    fetchDescriptor: async (path: string) => structuredClone(z.record(z.string(), z.custom<library.Descriptor>()).parse(snapshot.files)[path]!),
    fetchAttestation: async () => null,
  }
  const NFT = '0x1111111111111111111111111111111111111111'
  const format = (to: string, data: Hex) =>
    library.format(
      { chainId: 1, to, data, value: 0n },
      { externalDataProvider: {}, descriptorResolverOptions: { type: 'custom', resolver, trustedTokens: { 1: { [NFT]: 'erc721' } } } },
    )

  test('a bool is 0 or 1', async () => {
    expect((await format(NFT, approvalForAll(pad('0x1')))).warnings ?? []).toEqual([])
    const two = await format(NFT, approvalForAll(pad('0x2')))
    expect(two.warnings?.map((w) => w.code)).toContain('CALLDATA_DECODE_ERROR')
  })

  test('an array as long as the data allows, no longer', async () => {
    // requestExit(bytes[]) claiming 2^32 items in 68 bytes: unpatched, a million fields and a second of work.
    const started = performance.now()
    const model = await format('0x004c226fff73aa94b78a4df1a0e861797ba16819', concat([slice(call('requestExit(bytes[])', [[]]), 0, 4), pad('0x20'), pad(toHex(2 ** 32))]))
    expect(model.warnings?.map((w) => w.code)).toContain('CALLDATA_DECODE_ERROR')
    expect(performance.now() - started).toBeLessThan(500)
  })

  test('arguments past the end of the data are an error, not zeros', async () => {
    const short = slice(call('setApprovalForAll(address,bool)', [ROUTER, true]), 0, 36)
    expect((await format(NFT, short)).warnings?.map((w) => w.code)).toContain('CALLDATA_DECODE_ERROR')
  })
})
