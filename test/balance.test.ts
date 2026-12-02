import { describe, expect, test } from 'bun:test'
import { base } from 'viem/chains'
import { getBalance } from '../src/lib/balance'
import { WalletError } from '../src/lib/errors'
import { mockRpc, VITALIK, useTempHome } from './helpers'

useTempHome()

describe('getBalance', () => {
  test('returns the balance as decimal and wei strings', async () => {
    const rpc = mockRpc({ chainId: base.id, wei: 1_500_000_000_000_000_000n })
    try {
      const result = await getBalance({ target: VITALIK.toLowerCase(), chain: 'base', rpcUrl: rpc.url })
      expect(result).toEqual({
        address: VITALIK,
        ensName: null,
        chain: 'base',
        chainId: 8453,
        symbol: 'ETH',
        balance: '1.5',
        wei: '1500000000000000000',
      })
    } finally {
      rpc.stop()
    }
  })

  test('refuses an RPC that is on a different chain', async () => {
    const rpc = mockRpc({ chainId: 1, wei: 1n })
    try {
      const error = await getBalance({ target: VITALIK, chain: 'base', rpcUrl: rpc.url }).catch((e) => e)
      expect(error).toBeInstanceOf(WalletError)
      expect(error.code).toBe('CHAIN_MISMATCH')
    } finally {
      rpc.stop()
    }
  })

  test.each([
    ['not an address or name', 'nope'],
    ['bad checksum', '0xd8dA6BF26964aF9D7eEd9e03E53415D37aA96046'],
    ['too short', '0x1234'],
  ])('rejects %s without calling the RPC', async (_, target) => {
    const error = await getBalance({ target, chain: 'ethereum', rpcUrl: 'http://127.0.0.1:1' }).catch((e) => e)
    expect(error).toBeInstanceOf(WalletError)
    expect(error.code).toBe('INVALID_TARGET')
  })

  // viem retries a refused connection, and Windows takes about 2s to refuse each one.
  test('reports an unreachable RPC as a retryable RPC_ERROR', async () => {
    const error = await getBalance({ target: VITALIK, chain: 'ethereum', rpcUrl: 'http://127.0.0.1:1' }).catch((e) => e)
    expect(error).toBeInstanceOf(WalletError)
    expect(error.code).toBe('RPC_ERROR')
    expect(error.retryable).toBe(true)
  }, 20_000)
})
