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
