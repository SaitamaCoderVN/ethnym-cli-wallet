import {
  type Address,
  decodeFunctionData,
  encodeFunctionResult,
  erc20Abi,
  erc721Abi,
  getAddress,
  type Hex,
  keccak256,
  multicall3Abi,
  parseAbi,
  parseGwei,
  parseTransaction,
  recoverTransactionAddress,
  toHex,
} from 'viem'

// A tiny in-memory chain behind a JSON-RPC server: enough for viem to read
// balances, estimate fees and gas, call contracts (directly and through
// Multicall3), and send raw transactions and wait for their receipts. Tests
// never touch the network.

const MULTICALL3 = '0xca11bde05977b3631167028862be2a173976ca11'
const enumerableAbi = parseAbi(['function tokenOfOwnerByIndex(address owner, uint256 index) view returns (uint256)'])

export type MockToken = { name: string; symbol: string; decimals: number; balances: Record<string, bigint> }
export type MockNft = { name: string; symbol: string; owners: Record<string, string>; enumerable?: boolean }

export function mockChain({
  chainId = 1,
  balances = {},
  tokens = {},
  nfts = {},
  revertOnEstimate = false,
}: {
  chainId?: number
  balances?: Record<string, bigint>
  tokens?: Record<string, MockToken>
  nfts?: Record<string, MockNft>
  revertOnEstimate?: boolean
}) {
  const lower = (a: string) => a.toLowerCase()
  const eth = new Map(Object.entries(balances).map(([a, v]) => [lower(a), v]))
  const nonces = new Map<string, number>()
  const tokenMap = new Map(Object.entries(tokens).map(([a, t]) => [lower(a), { ...t, balances: new Map(Object.entries(t.balances).map(([o, v]) => [lower(o), v])) }]))
  const nftMap = new Map(Object.entries(nfts).map(([a, n]) => [lower(a), { ...n, owners: new Map(Object.entries(n.owners).map(([id, o]) => [id, lower(o)])) }]))
  const sent: { hash: Hex; from: Address; to: Address | undefined; value: bigint; data: Hex | undefined; maxFeePerGas: bigint }[] = []
  let block = 100n
  const baseFee = parseGwei('10')

  /** One contract call: returns the encoded result, or throws to revert. */
  function call(to: string, data: Hex, from?: string): Hex {
    const token = tokenMap.get(lower(to))
    if (token) {
      const { functionName, args } = decodeFunctionData({ abi: erc20Abi, data })
      if (functionName === 'balanceOf') return encodeFunctionResult({ abi: erc20Abi, functionName, result: token.balances.get(lower(args[0])) ?? 0n })
      if (functionName === 'name') return encodeFunctionResult({ abi: erc20Abi, functionName, result: token.name })
      if (functionName === 'symbol') return encodeFunctionResult({ abi: erc20Abi, functionName, result: token.symbol })
      if (functionName === 'decimals') return encodeFunctionResult({ abi: erc20Abi, functionName, result: token.decimals })
      if (functionName === 'transfer') {
        const have = token.balances.get(lower(from ?? '')) ?? 0n
        if (args[1] > have) throw new Error('ERC20: transfer amount exceeds balance')
        return encodeFunctionResult({ abi: erc20Abi, functionName, result: true })
      }
    }
    const nft = nftMap.get(lower(to))
    if (nft) {
      if (data.startsWith('0x2f745c59')) {
        if (nft.enumerable === false) throw new Error('not enumerable')
        const { args } = decodeFunctionData({ abi: enumerableAbi, data })
        const ids = [...nft.owners].filter(([, o]) => o === lower(args[0])).map(([id]) => BigInt(id))
        const id = ids[Number(args[1])]
        if (id === undefined) throw new Error('index out of range')
        return encodeFunctionResult({ abi: enumerableAbi, functionName: 'tokenOfOwnerByIndex', result: id })
      }
      const { functionName, args } = decodeFunctionData({ abi: erc721Abi, data })
      if (functionName === 'balanceOf') {
        return encodeFunctionResult({ abi: erc721Abi, functionName, result: BigInt([...nft.owners.values()].filter((o) => o === lower(args[0])).length) })
      }
      if (functionName === 'ownerOf') {
        const owner = nft.owners.get(String(args[0]))
        if (!owner) throw new Error('ERC721: invalid token ID')
        return encodeFunctionResult({ abi: erc721Abi, functionName, result: getAddress(owner) })
      }
      if (functionName === 'name') return encodeFunctionResult({ abi: erc721Abi, functionName, result: nft.name })
      if (functionName === 'symbol') return encodeFunctionResult({ abi: erc721Abi, functionName, result: nft.symbol })
      if (functionName === 'safeTransferFrom') return '0x'
    }
    if (lower(to) === MULTICALL3) {
      const { args } = decodeFunctionData({ abi: multicall3Abi, data })
      const results = (args[0] as readonly { target: Address; callData: Hex }[]).map((c) => {
        try {
          return { success: true, returnData: call(c.target, c.callData, from) }
        } catch {
          return { success: false, returnData: '0x' as Hex }
        }
      })
      return encodeFunctionResult({ abi: multicall3Abi, functionName: 'aggregate3', result: results })
    }
    throw new Error('no contract here')
  }

  function apply(tx: (typeof sent)[number]) {
    const from = lower(tx.from)
    nonces.set(from, (nonces.get(from) ?? 0) + 1)
    eth.set(from, (eth.get(from) ?? 0n) - tx.value - 21000n * tx.maxFeePerGas)
    if (tx.to) eth.set(lower(tx.to), (eth.get(lower(tx.to)) ?? 0n) + tx.value)
    const token = tx.to && tokenMap.get(lower(tx.to))
    if (token && tx.data) {
      const { args } = decodeFunctionData({ abi: erc20Abi, data: tx.data })
      const [to, amount] = args as [Address, bigint]
      token.balances.set(from, (token.balances.get(from) ?? 0n) - amount)
      token.balances.set(lower(to), (token.balances.get(lower(to)) ?? 0n) + amount)
    }
    const nft = tx.to && nftMap.get(lower(tx.to))
    if (nft && tx.data) {
      const { args } = decodeFunctionData({ abi: erc721Abi, data: tx.data })
      nft.owners.set(String(args[2]), lower(args[1] as string))
    }
  }

  const blockJson = () => ({
    number: toHex(block),
    hash: keccak256(toHex(block)),
    parentHash: keccak256(toHex(block - 1n)),
    timestamp: toHex(1_700_000_000n + block),
    baseFeePerGas: toHex(baseFee),
    gasLimit: toHex(30_000_000n),
    gasUsed: '0x0',
    miner: MULTICALL3,
    difficulty: '0x0',
    extraData: '0x',
    logsBloom: `0x${'0'.repeat(512)}`,
    nonce: '0x0000000000000000',
    sha3Uncles: keccak256('0x'),
    size: '0x0',
    stateRoot: keccak256('0x01'),
    transactionsRoot: keccak256('0x02'),
    receiptsRoot: keccak256('0x03'),
    transactions: [],
    uncles: [],
  })

  async function reply(method: string, params: any[]): Promise<unknown> {
    switch (method) {
      case 'eth_chainId':
        return toHex(chainId)
      case 'eth_blockNumber':
        return toHex(block)
      case 'eth_getBlockByNumber':
        return blockJson()
      case 'eth_getBalance':
        return toHex(eth.get(lower(params[0])) ?? 0n)
      case 'eth_getTransactionCount':
        return toHex(nonces.get(lower(params[0])) ?? 0)
      case 'eth_maxPriorityFeePerGas':
        return toHex(parseGwei('1'))
      case 'eth_gasPrice':
        return toHex(baseFee)
      case 'eth_estimateGas': {
        const tx = params[0]
        if (revertOnEstimate) throw { code: 3, message: 'execution reverted: nope' }
        if (tx.data && tx.data !== '0x') {
          try {
            call(tx.to, tx.data, tx.from)
          } catch (error) {
            throw { code: 3, message: `execution reverted: ${(error as Error).message}` }
          }
          return toHex(60_000)
        }
        return toHex(21_000)
      }
      case 'eth_call':
        try {
          return call(params[0].to, params[0].data, params[0].from)
        } catch (error) {
          throw { code: 3, message: `execution reverted: ${(error as Error).message}` }
        }
      case 'eth_sendRawTransaction': {
        const raw = params[0] as Hex
        const parsed = parseTransaction(raw)
        const tx = {
          hash: keccak256(raw),
          from: await recoverTransactionAddress({ serializedTransaction: raw as never }),
          to: parsed.to ? getAddress(parsed.to) : undefined,
          value: parsed.value ?? 0n,
          data: parsed.data,
          maxFeePerGas: parsed.maxFeePerGas ?? 0n,
        }
        sent.push(tx)
        apply(tx)
        block++
        return tx.hash
      }
      case 'eth_getTransactionReceipt': {
        const tx = sent.find((t) => t.hash === params[0])
        if (!tx) return null
        return {
          transactionHash: tx.hash,
          transactionIndex: '0x0',
          blockHash: keccak256(toHex(block)),
          blockNumber: toHex(block),
          from: tx.from,
          to: tx.to ?? null,
          cumulativeGasUsed: '0x5208',
          gasUsed: '0x5208',
          effectiveGasPrice: toHex(baseFee + parseGwei('1')),
          contractAddress: null,
          logs: [],
          logsBloom: `0x${'0'.repeat(512)}`,
          status: '0x1',
          type: '0x2',
        }
      }
      default:
        throw { code: -32601, message: `method ${method} not mocked` }
    }
  }

  const server = Bun.serve({
    port: 0,
    async fetch(req) {
      const body = (await req.json()) as { id: number; method: string; params: any[] } | { id: number; method: string; params: any[] }[]
      const one = async ({ id, method, params }: { id: number; method: string; params: any[] }) => {
        try {
          return { jsonrpc: '2.0', id, result: await reply(method, params ?? []) }
        } catch (error) {
          return { jsonrpc: '2.0', id, error: error as object }
        }
      }
      return Response.json(Array.isArray(body) ? await Promise.all(body.map(one)) : await one(body))
    },
  })
  return { url: server.url.href, sent, balanceOf: (a: string) => eth.get(lower(a)) ?? 0n, stop: () => server.stop(true) }
}
