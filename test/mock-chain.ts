import { z } from 'incur'
import { Secp256k1, Signature } from 'ox'
import {
  type Address,
  decodeAbiParameters,
  decodeFunctionData,
  encodeAbiParameters,
  encodeFunctionResult,
  erc20Abi,
  erc721Abi,
  getAddress,
  hashTypedData,
  type Hex,
  hexToNumber,
  keccak256,
  multicall3Abi,
  parseAbi,
  parseAbiParameters,
  parseGwei,
  parseTransaction,
  pad,
  recoverTransactionAddress,
  size,
  slice,
  toHex,
  zeroAddress,
  zeroHash,
} from 'viem'
import { recoverAuthorizationAddress } from 'viem/utils'
import fixture from './fixtures/safe-1.5.0-code.json'
import { factoryAbi, SAFE_SLOTS, SENTINEL, safeAbi } from '../src/lib/safe/abi'
import { SAFE_1_5_0 } from '../src/lib/safe/deployments'
import { decodeMultiSend } from '../src/lib/safe/safe-tx'
import { predictSafeAddress } from '../src/lib/safe/setup'
import { RPC_PAY } from '../src/lib/rpc-pay'

// A tiny in-memory chain behind a JSON-RPC server: enough for viem to read
// balances, estimate fees and gas, call contracts (directly and through
// Multicall3), and send raw transactions and wait for their receipts. Tests
// never touch the network.

const MULTICALL3 = '0xca11bde05977b3631167028862be2a173976ca11'
const enumerableAbi = parseAbi(['function tokenOfOwnerByIndex(address owner, uint256 index) view returns (uint256)'])
// RpcPay (zxstimlabs/rpc-pay-contracts): what zxstim-rpc credits are bought with.
const rpcPayAbi = parseAbi([
  'function pay(bytes32 memo) payable',
  'function payToken(bytes32 memo, address token, uint256 amount)',
  'struct Payment { address token; uint64 amount; uint32 paidAt; }',
  'function paymentsBatch(bytes32[] memos) view returns (Payment[])',
])
const RPC_PAY_TREASURY = '0x000000000000000000000000000000000000beef'

// Calibur v1.1.0 and AmbireAccount7702, as their Solidity sources have them:
// the batch a delegated account signs, checked the way each contract checks it.
const CALIBUR = '0x000000005c84f8fd50b21cac312528a64437030e'
const AMBIRE = '0x5a7fc11397e9a8ad41bf10bf13f22b0a63f96f6d'
const caliburAbi = parseAbi([
  'struct Call { address to; uint256 value; bytes data; }',
  'struct BatchedCall { Call[] calls; bool revertOnFailure; }',
  'struct SignedBatchedCall { BatchedCall batchedCall; uint256 nonce; bytes32 keyHash; address executor; uint256 deadline; }',
  'function execute(SignedBatchedCall signedBatchedCall, bytes wrappedSignature) payable',
  'function execute(BatchedCall batchedCall) payable',
  'function getSeq(uint256 key) view returns (uint256 seq)',
  'function eip712Domain() view returns (bytes1 fields, string name, string version, uint256 chainId, address verifyingContract, bytes32 salt, uint256[] extensions)',
])
const ambireAbi = parseAbi([
  'struct Transaction { address to; uint256 value; bytes data; }',
  'function execute(Transaction[] calls, bytes signature) payable',
  'function executeBySender(Transaction[] calls) payable',
  'function nonce() view returns (uint256)',
])
const CALL_TYPE = [
  { name: 'to', type: 'address' },
  { name: 'value', type: 'uint256' },
  { name: 'data', type: 'bytes' },
] as const

/** A Safe already deployed on the mock chain. */
export type MockSafe = { owners: string[]; threshold: number; nonce?: bigint; modules?: string[]; guard?: string; singleton?: string; fallbackHandler?: string }

/** The start of a real Safe proxy's code: any non-empty code reads as deployed. */
const PROXY_CODE = '0x608060405273ffffffffffffffffffffffffffffffffffffffff600054167fa619486e' as Hex

const SAFE_TX_TYPES = {
  SafeTx: [
    { name: 'to', type: 'address' },
    { name: 'value', type: 'uint256' },
    { name: 'data', type: 'bytes' },
    { name: 'operation', type: 'uint8' },
    { name: 'safeTxGas', type: 'uint256' },
    { name: 'baseGas', type: 'uint256' },
    { name: 'gasPrice', type: 'uint256' },
    { name: 'gasToken', type: 'address' },
    { name: 'refundReceiver', type: 'address' },
    { name: 'nonce', type: 'uint256' },
  ],
} as const

const lower = (a: string) => a.toLowerCase()
/** An address as a storage word. */
const word = (address: string | undefined) => pad((address ?? zeroAddress) as Hex)
/** Whether a replacement's fee is enough to replace a pending transaction's: 10% more, as geth wants. */
const outbids = (fee: bigint, old: bigint) => fee > old && fee >= (old * 110n) / 100n

// What JSON-RPC requests carry, checked as they come in.
const hex = z.templateLiteral(['0x', z.string()])
const RpcRequest = z.object({ id: z.number(), method: z.string(), params: z.array(z.unknown()).optional() })
/** eth_call's and eth_estimateGas's transaction. */
const CallRequest = z.object({
  to: z.string().nullish(),
  from: z.string().nullish(),
  data: hex.nullish(),
  value: hex.nullish(),
  authorizationList: z.array(z.unknown()).nullish(),
})

export type MockToken = { name: string; symbol: string; decimals: number; balances: Record<string, bigint> }
export type MockNft = { name: string; symbol: string; owners: Record<string, string>; enumerable?: boolean }

export function mockChain({
  chainId = 1,
  balances = {},
  tokens = {},
  nfts = {},
  revertOnEstimate = false,
  safeContracts = false,
  safes = {},
  mempool = false,
  rpcPay = false,
  plainCallGas,
}: {
  chainId?: number
  balances?: Record<string, bigint>
  tokens?: Record<string, MockToken>
  nfts?: Record<string, MockNft>
  revertOnEstimate?: boolean
  /** Safe's v1.5.0 contracts, with their real code: a factory that deploys Safes, Safes that check signatures, and MultiSendCallOnly. */
  safeContracts?: boolean
  /** Safes already deployed, by address. */
  safes?: Record<string, MockSafe>
  /**
   * Hold sent transactions in a mempool until `mine()`, as a busy network
   * would: one with a pending one's sender and nonce replaces it when it pays
   * 10% more (both fees, as geth wants), and is refused otherwise.
   */
  mempool?: boolean
  /** RpcPay at its address: records payments by memo and forwards them to a treasury. */
  rpcPay?: boolean
  /**
   * What a transfer without value costs, as on a chain whose newer gas rules
   * charge less for it than for moving ETH (15,000 to another account on
   * Sepolia); one with value still costs 21,000, and the node refuses a
   * transfer given less gas than it costs ("intrinsic gas too low").
   */
  plainCallGas?: number
}) {
  const eth = new Map(Object.entries(balances).map(([a, v]) => [lower(a), v]))
  const nonces = new Map<string, number>()
  const tokenMap = new Map(
    Object.entries(tokens).map(([a, t]) => [lower(a), { ...t, balances: new Map(Object.entries(t.balances).map(([o, v]) => [lower(o), v])), allowances: new Map<string, bigint>() }]),
  )
  /** RpcPay's payments, by memo. */
  const rpcPayments = new Map<string, { token: Address; amount: bigint; paidAt: number }>()
  const nftMap = new Map(Object.entries(nfts).map(([a, n]) => [lower(a), { ...n, owners: new Map(Object.entries(n.owners).map(([id, o]) => [id, lower(o)])) }]))
  /** An EIP-7702 authorization, with the address that signed it. */
  type Authorization = { authority: Address; address: Address; chainId: number; nonce: number }
  const sent: {
    hash: Hex
    from: Address
    to: Address | undefined
    value: bigint
    data: Hex | undefined
    maxFeePerGas: bigint
    authorizations?: Authorization[]
    status?: 'success' | 'reverted'
    nonce: number
    gas: bigint
    maxPriorityFeePerGas: bigint
    /** As signed, for eth_getTransactionByHash. */
    authorizationList?: unknown[]
    /** The block it was mined in; null while it waits in the mempool. */
    blockNumber: bigint | null
    /** Replaced in the mempool by another with its nonce: gone, as nodes forget them. */
    dropped?: boolean
  }[] = []
  let block = 100n
  /** Each block's transactions, by hash. */
  const blocks = new Map<bigint, Hex[]>()
  const waiting = (from: string) => sent.filter((t) => t.blockNumber === null && !t.dropped && lower(t.from) === lower(from))
  const known = (hash: string) => sent.find((t) => t.hash === hash && !t.dropped)
  /** Mines what's waiting, in nonce order: one block. */
  function mine() {
    block++
    const included: Hex[] = []
    for (;;) {
      const next = sent.find((t) => t.blockNumber === null && !t.dropped && t.nonce === (nonces.get(lower(t.from)) ?? 0))
      if (!next) break
      apply(next)
      next.blockNumber = block
      included.push(next.hash)
    }
    blocks.set(block, included)
  }
  const txJson = (tx: (typeof sent)[number]) => ({
    hash: tx.hash,
    from: tx.from,
    to: tx.to ?? null,
    input: tx.data ?? '0x',
    value: toHex(tx.value),
    nonce: toHex(tx.nonce),
    gas: toHex(tx.gas),
    maxFeePerGas: toHex(tx.maxFeePerGas),
    maxPriorityFeePerGas: toHex(tx.maxPriorityFeePerGas),
    type: tx.authorizationList ? '0x4' : '0x2',
    chainId: toHex(chainId),
    accessList: [],
    ...(tx.authorizationList ? { authorizationList: tx.authorizationList } : {}),
    blockNumber: tx.blockNumber === null ? null : toHex(tx.blockNumber),
    blockHash: tx.blockNumber === null ? null : keccak256(toHex(tx.blockNumber)),
    transactionIndex: tx.blockNumber === null ? null : '0x0',
    v: '0x0',
    r: `0x${'1'.repeat(64)}`,
    s: `0x${'2'.repeat(64)}`,
    yParity: '0x0',
  })
  const baseFee = parseGwei('10')

  // Safe's contracts and the Safes on this chain.
  const code = new Map<string, Hex>(safeContracts ? Object.entries(fixture as Record<string, Hex>).map(([a, c]) => [lower(a), c]) : [])
  const storage = new Map<string, Map<string, Hex>>()
  /** Batch nonces of delegated accounts: Calibur's sequence for key 0, and Ambire's nonce. */
  const batchNonces = new Map<string, bigint>()
  type SafeState = { owners: string[]; threshold: number; nonce: bigint; modules: string[]; approved: Set<string> }
  const safeMap = new Map<string, SafeState>()
  function deploySafe(address: string, safe: MockSafe) {
    code.set(lower(address), PROXY_CODE)
    const slots = new Map<string, Hex>()
    slots.set(SAFE_SLOTS.singleton, word(safe.singleton ?? (chainId === 1 ? SAFE_1_5_0.singleton.address : SAFE_1_5_0.singletonL2.address)))
    slots.set(SAFE_SLOTS.fallbackHandler, word(safe.fallbackHandler ?? SAFE_1_5_0.fallbackHandler.address))
    if (safe.guard) slots.set(SAFE_SLOTS.guard, word(safe.guard))
    storage.set(lower(address), slots)
    safeMap.set(lower(address), { owners: safe.owners.map(lower), threshold: safe.threshold, nonce: safe.nonce ?? 0n, modules: (safe.modules ?? []).map(lower), approved: new Set() })
  }
  for (const [address, safe] of Object.entries(safes)) deploySafe(address, safe)
  if (rpcPay) code.set(lower(RPC_PAY), '0x6080604052')

  /** Everything a call can change, to put back after eth_call and eth_estimateGas. */
  function snapshot() {
    const copy = {
      eth: new Map(eth),
      tokens: new Map([...tokenMap].map(([a, t]) => [a, new Map(t.balances)])),
      allowances: new Map([...tokenMap].map(([a, t]) => [a, new Map(t.allowances)])),
      rpcPayments: new Map(rpcPayments),
      nfts: new Map([...nftMap].map(([a, n]) => [a, new Map(n.owners)])),
      code: new Map(code),
      storage: new Map([...storage].map(([a, m]) => [a, new Map(m)])),
      safes: new Map([...safeMap].map(([a, s]) => [a, { ...s, approved: new Set(s.approved) }])),
      batchNonces: new Map(batchNonces),
    }
    return () => {
      for (const [m, c] of [
        [eth, copy.eth],
        [code, copy.code],
        [storage, copy.storage],
        [safeMap, copy.safes],
        [batchNonces, copy.batchNonces],
        [rpcPayments, copy.rpcPayments],
      ] as [Map<string, unknown>, Map<string, unknown>][]) {
        m.clear()
        for (const [k, v] of c) m.set(k, v)
      }
      for (const [a, b] of copy.tokens) tokenMap.get(a)!.balances = b
      for (const [a, b] of copy.allowances) tokenMap.get(a)!.allowances = b
      for (const [a, o] of copy.nfts) nftMap.get(a)!.owners = o
    }
  }

  /** Moves value and runs a call from a contract (a Safe), changing state. Throws to revert. */
  /** Whether anything runs at `address`: data sent to anything else (a message) is just stored. */
  function isContract(address: string) {
    const a = lower(address)
    return code.has(a) || tokenMap.has(a) || nftMap.has(a) || safeMap.has(a) || a === MULTICALL3
  }

  function move(from: string, to: string, value: bigint, data: Hex) {
    const have = eth.get(lower(from)) ?? 0n
    if (value > have) throw new Error('not enough ETH')
    eth.set(lower(from), have - value)
    eth.set(lower(to), (eth.get(lower(to)) ?? 0n) + value)
    if (data === '0x' || !isContract(to)) return
    const token = tokenMap.get(lower(to))
    if (token) {
      const { functionName, args } = decodeFunctionData({ abi: erc20Abi, data })
      if (functionName === 'approve') {
        token.allowances.set(`${lower(from)}:${lower(args[0])}`, args[1])
        return
      }
      if (functionName !== 'transfer') throw new Error(`mock token: ${functionName} not supported`)
      const [recipient, amount] = args
      const held = token.balances.get(lower(from)) ?? 0n
      if (amount > held) throw new Error('ERC20: transfer amount exceeds balance')
      token.balances.set(lower(from), held - amount)
      token.balances.set(lower(recipient), (token.balances.get(lower(recipient)) ?? 0n) + amount)
      return
    }
    const nft = nftMap.get(lower(to))
    if (nft) {
      const { args } = decodeFunctionData({ abi: erc721Abi, data })
      if (nft.owners.get(String(args[2])) !== lower(from)) throw new Error('ERC721: caller is not token owner')
      nft.owners.set(String(args[2]), lower(args[1] as string))
      return
    }
    call(to, data, from, value)
  }

  /**
   * Safe's checkSignatures: enough signatures from owners, sorted ascending.
   * ECDSA ones, and approved-hash ones (v = 1), which count when that owner
   * approved the hash on-chain or is the sender. Same error codes.
   */
  function checkSignatures(safe: SafeState, hash: Hex, signatures: Hex, sender: string | undefined) {
    if (size(signatures) < safe.threshold * 65) throw new Error('GS020')
    let last = 0n
    for (let i = 0; i < safe.threshold; i++) {
      const part = slice(signatures, i * 65, i * 65 + 65)
      const v = hexToNumber(slice(part, 64, 65))
      let signer: string
      if (v === 1) {
        signer = getAddress(slice(part, 12, 32))
        if (lower(signer) !== lower(sender ?? '') && !safe.approved.has(`${lower(signer)}:${hash}`)) throw new Error('GS025')
      } else if (v === 27 || v === 28) {
        signer = Secp256k1.recoverAddress({ payload: hash, signature: Signature.fromHex(part) })
      } else throw new Error(`mock Safe: signature type ${v} not supported`)
      const n = BigInt(signer)
      if (n <= last || !safe.owners.includes(lower(signer))) throw new Error('GS026')
      last = n
    }
  }

  /** A call to an account delegating (EIP-7702) to Calibur or Ambire: runs their code's batch functions. */
  function delegatedCall(account: string, delegate: string, data: Hex, from: string | undefined): Hex {
    const a = lower(account)
    const run = (calls: readonly { to: string; value: bigint; data: Hex }[]) => {
      for (const c of calls) move(account, c.to, c.value, c.data)
    }
    if (delegate === CALIBUR) {
      const { functionName, args } = decodeFunctionData({ abi: caliburAbi, data })
      if (functionName === 'getSeq') return encodeFunctionResult({ abi: caliburAbi, functionName, result: batchNonces.get(a) ?? 0n })
      if (functionName === 'eip712Domain') {
        return encodeFunctionResult({ abi: caliburAbi, functionName, result: ['0x1f', 'Calibur', '1.0.0', BigInt(chainId), getAddress(account), pad(CALIBUR as Hex), []] })
      }
      if (args.length === 1) {
        // execute(BatchedCall): the account itself.
        if (lower(from ?? '') !== a) throw new Error('Unauthorized')
        run(args[0].calls)
        return '0x'
      }
      const [signed, wrapped] = args as unknown as [
        { batchedCall: { calls: { to: string; value: bigint; data: Hex }[]; revertOnFailure: boolean }; nonce: bigint; keyHash: Hex; executor: string; deadline: bigint },
        Hex,
      ]
      if (lower(signed.executor) !== zeroAddress && lower(signed.executor) !== lower(from ?? '')) throw new Error('Unauthorized')
      if (signed.deadline !== 0n && 1_700_000_000n + block > signed.deadline) throw new Error('SignatureExpired')
      const seq = batchNonces.get(a) ?? 0n
      if (signed.nonce !== seq) throw new Error('InvalidNonce')
      batchNonces.set(a, seq + 1n)
      const [signature] = decodeAbiParameters(parseAbiParameters('bytes, bytes'), wrapped)
      const digest = hashTypedData({
        domain: { name: 'Calibur', version: '1.0.0', chainId, verifyingContract: getAddress(account), salt: pad(CALIBUR as Hex) },
        types: {
          SignedBatchedCall: [
            { name: 'batchedCall', type: 'BatchedCall' },
            { name: 'nonce', type: 'uint256' },
            { name: 'keyHash', type: 'bytes32' },
            { name: 'executor', type: 'address' },
            { name: 'deadline', type: 'uint256' },
          ],
          BatchedCall: [
            { name: 'calls', type: 'Call[]' },
            { name: 'revertOnFailure', type: 'bool' },
          ],
          Call: CALL_TYPE,
        },
        primaryType: 'SignedBatchedCall',
        message: signed as never,
      })
      if (signed.keyHash !== zeroHash || lower(Secp256k1.recoverAddress({ payload: digest, signature: Signature.fromHex(signature) })) !== a) throw new Error('InvalidSignature')
      run(signed.batchedCall.calls)
      return '0x'
    }
    if (delegate === AMBIRE) {
      const { functionName, args } = decodeFunctionData({ abi: ambireAbi, data })
      if (functionName === 'nonce') return encodeFunctionResult({ abi: ambireAbi, functionName, result: batchNonces.get(a) ?? 0n })
      if (functionName === 'executeBySender') {
        if (lower(from ?? '') !== a) throw new Error('INSUFFICIENT_PRIVILEGE')
        run(args[0])
        return '0x'
      }
      const [calls, signature] = args as unknown as [{ to: Address; value: bigint; data: Hex }[], Hex]
      const nonce = batchNonces.get(a) ?? 0n
      batchNonces.set(a, nonce + 1n)
      const hash = keccak256(encodeAbiParameters(parseAbiParameters('address, uint256, uint256, (address to, uint256 value, bytes data)[]'), [getAddress(account), BigInt(chainId), nonce, calls]))
      const digest = hashTypedData({
        domain: { name: 'Ambire', version: '1', chainId, verifyingContract: getAddress(account), salt: zeroHash },
        types: {
          AmbireExecuteAccountOp: [
            { name: 'account', type: 'address' },
            { name: 'chainId', type: 'uint256' },
            { name: 'nonce', type: 'uint256' },
            { name: 'calls', type: 'Transaction[]' },
            { name: 'hash', type: 'bytes32' },
          ],
          Transaction: CALL_TYPE,
        },
        primaryType: 'AmbireExecuteAccountOp',
        message: { account: getAddress(account), chainId: BigInt(chainId), nonce, calls, hash },
      })
      // {r}{s}{v}{mode}, mode 0: the digest as signed.
      if (size(signature) !== 66 || slice(signature, 65) !== '0x00') throw new Error('SV_SIGMODE')
      if (lower(Secp256k1.recoverAddress({ payload: digest, signature: Signature.fromHex(slice(signature, 0, 65)) })) !== a) throw new Error('INSUFFICIENT_PRIVILEGE')
      run(calls)
      return '0x'
    }
    throw new Error(`mock: the delegate ${delegate} runs nothing here`)
  }

  /** One contract call: returns the encoded result, or throws to revert. Safe calls change state; eth_call puts it back. */
  function call(to: string, data: Hex, from?: string, value = 0n): Hex {
    const designator = code.get(lower(to))
    if (designator?.startsWith('0xef0100')) return delegatedCall(to, `0x${designator.slice(8)}`, data, from)
    if (lower(to) === lower(SAFE_1_5_0.factory.address) && code.has(lower(to))) {
      const { functionName, args } = decodeFunctionData({ abi: factoryAbi, data })
      if (functionName !== 'createProxyWithNonce') throw new Error(`mock factory: ${functionName} not supported`)
      const [singleton, initializer, saltNonce] = args
      const setup = decodeFunctionData({ abi: safeAbi, data: initializer })
      if (setup.functionName !== 'setup') throw new Error('mock factory: not a setup call')
      const [owners, threshold, setupTo, , fallbackHandler, paymentToken, payment, paymentReceiver] = setup.args
      const address = predictSafeAddress({
        version: '1.5.0',
        factory: SAFE_1_5_0.factory.address,
        singleton,
        owners: [...owners],
        threshold: Number(threshold),
        to: setupTo,
        data: setup.args[3],
        fallbackHandler,
        paymentToken,
        payment: payment.toString(),
        paymentReceiver,
        saltNonce: saltNonce.toString(),
      })
      if (code.has(lower(address))) throw new Error('Create2 call failed')
      const toL2 = lower(setupTo) === lower(SAFE_1_5_0.safeToL2Setup.address) && chainId !== 1
      deploySafe(address, { owners: [...owners], threshold: Number(threshold), singleton: toL2 ? SAFE_1_5_0.singletonL2.address : singleton, fallbackHandler })
      return encodeFunctionResult({ abi: factoryAbi, functionName, result: address })
    }
    if (lower(to) === lower(SAFE_1_5_0.multiSendCallOnly.address) && code.has(lower(to))) {
      const calls = decodeMultiSend(data)
      if (!calls) throw new Error('mock MultiSendCallOnly: bad data')
      for (const c of calls) {
        if (c.operation !== 0) throw new Error('MultiSendCallOnly: no delegatecall')
        move(to, c.to, c.value, c.data)
      }
      return '0x'
    }
    const safe = safeMap.get(lower(to))
    if (safe) {
      const { functionName, args } = decodeFunctionData({ abi: safeAbi, data })
      if (functionName === 'getOwners') return encodeFunctionResult({ abi: safeAbi, functionName, result: safe.owners.map((o) => getAddress(o)) })
      if (functionName === 'getThreshold') return encodeFunctionResult({ abi: safeAbi, functionName, result: BigInt(safe.threshold) })
      if (functionName === 'nonce') return encodeFunctionResult({ abi: safeAbi, functionName, result: safe.nonce })
      if (functionName === 'VERSION') return encodeFunctionResult({ abi: safeAbi, functionName, result: '1.5.0' })
      if (functionName === 'approveHash') {
        if (!safe.owners.includes(lower(from ?? ''))) throw new Error('GS030')
        safe.approved.add(`${lower(from!)}:${args[0].toLowerCase()}`)
        return '0x'
      }
      if (functionName === 'approvedHashes') {
        return encodeFunctionResult({ abi: safeAbi, functionName, result: safe.approved.has(`${lower(args[0])}:${args[1].toLowerCase()}`) ? 1n : 0n })
      }
      if (functionName === 'getModulesPaginated') {
        return encodeFunctionResult({ abi: safeAbi, functionName, result: [safe.modules.map((m) => getAddress(m)), SENTINEL] })
      }
      if (functionName === 'execTransaction') {
        const [txTo, txValue, txData, operation, safeTxGas, baseGas, gasPrice, gasToken, refundReceiver, signatures] = args
        const hash = hashTypedData({
          domain: { chainId, verifyingContract: getAddress(to) },
          types: SAFE_TX_TYPES,
          primaryType: 'SafeTx',
          message: { to: txTo, value: txValue, data: txData, operation, safeTxGas, baseGas, gasPrice, gasToken, refundReceiver, nonce: safe.nonce },
        })
        checkSignatures(safe, hash, signatures, from)
        safe.nonce++
        if (operation !== 0) throw new Error('mock Safe: delegatecall not supported')
        try {
          move(to, txTo, txValue, txData)
        } catch {
          // With safeTxGas and gasPrice 0, a failed call reverts the whole transaction.
          throw new Error('GS013')
        }
        return encodeFunctionResult({ abi: safeAbi, functionName, result: true })
      }
      throw new Error(`mock Safe: ${functionName} not supported`)
    }
    if (rpcPay && lower(to) === lower(RPC_PAY)) {
      const { functionName, args } = decodeFunctionData({ abi: rpcPayAbi, data })
      if (functionName === 'paymentsBatch') {
        const result = args[0].map((memo) => rpcPayments.get(lower(memo)) ?? { token: zeroAddress, amount: 0n, paidAt: 0 })
        return encodeFunctionResult({ abi: rpcPayAbi, functionName, result })
      }
      const memo = lower(args[0])
      if (rpcPayments.has(memo)) throw new Error('MemoUsed')
      const paidAt = Number(1_700_000_000n + block)
      if (functionName === 'pay') {
        if (value === 0n) throw new Error('NotATier')
        // move() brought the ETH here; RpcPay forwards it to the treasury.
        eth.set(lower(to), (eth.get(lower(to)) ?? 0n) - value)
        eth.set(RPC_PAY_TREASURY, (eth.get(RPC_PAY_TREASURY) ?? 0n) + value)
        rpcPayments.set(memo, { token: zeroAddress, amount: value, paidAt })
        return '0x'
      }
      const [, tokenAddress, amount] = args as unknown as [Hex, Address, bigint]
      const paid = tokenMap.get(lower(tokenAddress))
      if (!paid) throw new Error('TokenNotAccepted')
      const key = `${lower(from ?? '')}:${lower(to)}`
      const allowed = paid.allowances.get(key) ?? 0n
      const held = paid.balances.get(lower(from ?? '')) ?? 0n
      if (amount > allowed) throw new Error('ERC20: insufficient allowance')
      if (amount > held) throw new Error('ERC20: transfer amount exceeds balance')
      paid.allowances.set(key, allowed - amount)
      paid.balances.set(lower(from!), held - amount)
      paid.balances.set(RPC_PAY_TREASURY, (paid.balances.get(RPC_PAY_TREASURY) ?? 0n) + amount)
      rpcPayments.set(memo, { token: getAddress(tokenAddress), amount, paidAt })
      return '0x'
    }
    const token = tokenMap.get(lower(to))
    if (token) {
      const { functionName, args } = decodeFunctionData({ abi: erc20Abi, data })
      if (functionName === 'allowance') return encodeFunctionResult({ abi: erc20Abi, functionName, result: token.allowances.get(`${lower(args[0])}:${lower(args[1])}`) ?? 0n })
      if (functionName === 'approve') {
        token.allowances.set(`${lower(from ?? '')}:${lower(args[0])}`, args[1])
        return encodeFunctionResult({ abi: erc20Abi, functionName, result: true })
      }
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
      const results = (args[0] as readonly { target: Address; callData: Hex }[]).map((c): { success: boolean; returnData: Hex } => {
        try {
          return { success: true, returnData: call(c.target, c.callData, from) }
        } catch {
          return { success: false, returnData: '0x' }
        }
      })
      return encodeFunctionResult({ abi: multicall3Abi, functionName: 'aggregate3', result: results })
    }
    throw new Error('no contract here')
  }

  function apply(tx: (typeof sent)[number]) {
    const from = lower(tx.from)
    nonces.set(from, (nonces.get(from) ?? 0) + 1)
    // EIP-7702: after the sender's nonce goes up, each valid authorization sets
    // its signer's code (or clears it, for the zero address) and uses its nonce.
    // Invalid ones are skipped, not fatal.
    for (const a of tx.authorizations ?? []) {
      const authority = lower(a.authority)
      if (a.chainId !== 0 && a.chainId !== chainId) continue
      if ((nonces.get(authority) ?? 0) !== a.nonce) continue
      const current = code.get(authority)
      if (current && !current.startsWith('0xef0100')) continue
      if (lower(a.address) === zeroAddress) code.delete(authority)
      else code.set(authority, `0xef0100${a.address.slice(2).toLowerCase()}` as Hex)
      nonces.set(authority, a.nonce + 1)
    }
    if (tx.to && code.has(lower(tx.to))) {
      // A Safe, the factory or MultiSendCallOnly: runs for real, or reverts and changes nothing but the fee.
      eth.set(from, (eth.get(from) ?? 0n) - 21000n * tx.maxFeePerGas)
      const restore = snapshot()
      try {
        move(from, tx.to, tx.value, tx.data ?? '0x')
        tx.status = 'success'
      } catch {
        restore()
        tx.status = 'reverted'
      }
      return
    }
    eth.set(from, (eth.get(from) ?? 0n) - tx.value - 21000n * tx.maxFeePerGas)
    if (tx.to) eth.set(lower(tx.to), (eth.get(lower(tx.to)) ?? 0n) + tx.value)
    const token = tx.to && tokenMap.get(lower(tx.to))
    if (token && tx.data) {
      const { functionName, args } = decodeFunctionData({ abi: erc20Abi, data: tx.data })
      const [to, amount] = args as [Address, bigint]
      if (functionName === 'approve') {
        token.allowances.set(`${from}:${lower(to)}`, amount)
      } else {
        token.balances.set(from, (token.balances.get(from) ?? 0n) - amount)
        token.balances.set(lower(to), (token.balances.get(lower(to)) ?? 0n) + amount)
      }
    }
    const nft = tx.to && nftMap.get(lower(tx.to))
    if (nft && tx.data) {
      const { args } = decodeFunctionData({ abi: erc721Abi, data: tx.data })
      nft.owners.set(String(args[2]), lower(args[1] as string))
    }
  }

  const blockJson = (n = block, full = false) => ({
    number: toHex(n),
    hash: keccak256(toHex(n)),
    parentHash: keccak256(toHex(n - 1n)),
    timestamp: toHex(1_700_000_000n + n),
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
    transactions: (blocks.get(n) ?? []).map((hash) => (full ? txJson(known(hash)!) : hash)),
    uncles: [],
  })

  async function reply(method: string, params: unknown[]): Promise<unknown> {
    switch (method) {
      case 'eth_chainId':
        return toHex(chainId)
      case 'eth_blockNumber':
        return toHex(block)
      case 'eth_getBlockByNumber': {
        const [at, full] = params
        const n = typeof at === 'string' && at.startsWith('0x') ? BigInt(at) : block
        return n > block ? null : blockJson(n, full === true)
      }
      case 'eth_getBalance':
        return toHex(eth.get(lower(z.string().parse(params[0]))) ?? 0n)
      case 'eth_getTransactionCount': {
        const address = z.string().parse(params[0])
        const confirmed = nonces.get(lower(address)) ?? 0
        if (params[1] !== 'pending') return toHex(confirmed)
        // The mempool's in a row from there count too.
        let next = confirmed
        while (waiting(address).some((t) => t.nonce === next)) next++
        return toHex(next)
      }
      case 'eth_maxPriorityFeePerGas':
        return toHex(parseGwei('1'))
      case 'eth_gasPrice':
        return toHex(baseFee)
      case 'eth_getCode':
        return code.get(lower(z.string().parse(params[0]))) ?? '0x'
      case 'eth_getStorageAt':
        return storage.get(lower(z.string().parse(params[0])))?.get(pad(hex.parse(params[1]))) ?? pad('0x0')
      case 'eth_estimateGas': {
        const tx = CallRequest.parse(params[0])
        if (revertOnEstimate) throw { code: 3, message: 'execution reverted: nope' }
        // EIP-7702: 25,000 per authorization, on top of the call.
        const authorizationGas = 25_000 * (tx.authorizationList?.length ?? 0)
        if (authorizationGas) return toHex(21_000 + authorizationGas)
        if (tx.data && tx.data !== '0x' && tx.to && !isContract(tx.to)) {
          // Data to an address without code: 21,000 plus the calldata floor (EIP-7623).
          let gas = 21_000
          for (let i = 2; i < tx.data.length; i += 2) gas += tx.data.slice(i, i + 2) === '00' ? 10 : 40
          return toHex(gas)
        }
        if (tx.data && tx.data !== '0x') {
          const restore = snapshot()
          try {
            call(tx.to ?? '', tx.data, tx.from ?? undefined, tx.value ? BigInt(tx.value) : 0n)
          } catch (error) {
            throw { code: 3, message: `execution reverted: ${(error as Error).message}` }
          } finally {
            restore()
          }
          return toHex(60_000)
        }
        return toHex(plainCallGas !== undefined && !BigInt(tx.value ?? 0) ? plainCallGas : 21_000)
      }
      case 'eth_call': {
        const tx = CallRequest.parse(params[0])
        const restore = snapshot()
        try {
          return call(tx.to ?? '', tx.data ?? '0x', tx.from ?? undefined, tx.value ? BigInt(tx.value) : 0n)
        } catch (error) {
          throw { code: 3, message: `execution reverted: ${(error as Error).message}` }
        } finally {
          restore()
        }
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
          maxFeePerGas: parsed.maxFeePerGas ?? parsed.gasPrice ?? 0n,
          maxPriorityFeePerGas: parsed.maxPriorityFeePerGas ?? parsed.gasPrice ?? 0n,
          nonce: parsed.nonce ?? 0,
          gas: parsed.gas ?? 0n,
          blockNumber: null as bigint | null,
          ...(parsed.type === 'eip7702'
            ? {
                authorizationList: (parsed.authorizationList ?? []).map((a) => ({
                  address: a.address,
                  chainId: toHex(a.chainId),
                  nonce: toHex(a.nonce),
                  r: a.r,
                  s: a.s,
                  yParity: toHex(a.yParity ?? 0),
                })),
              }
            : {}),
          authorizations:
            parsed.type === 'eip7702'
              ? await Promise.all(
                  (parsed.authorizationList ?? []).map(async (a) => ({
                    authority: await recoverAuthorizationAddress({ authorization: a }),
                    address: getAddress(a.address),
                    chainId: a.chainId,
                    nonce: a.nonce,
                  })),
                )
              : undefined,
        }
        if (plainCallGas !== undefined && (!tx.data || tx.data === '0x') && tx.gas < (tx.value ? 21_000n : BigInt(plainCallGas))) {
          throw { code: -32000, message: 'intrinsic gas too low' }
        }
        if (mempool) {
          // As geth: the very transaction again, while it waits.
          if (waiting(tx.from).some((t) => t.hash === tx.hash)) throw { code: -32000, message: 'already known' }
          if (tx.nonce < (nonces.get(lower(tx.from)) ?? 0)) throw { code: -32000, message: 'nonce too low' }
          const pending = waiting(tx.from).find((t) => t.nonce === tx.nonce)
          if (pending) {
            if (!outbids(tx.maxFeePerGas, pending.maxFeePerGas) || !outbids(tx.maxPriorityFeePerGas, pending.maxPriorityFeePerGas)) {
              throw { code: -32000, message: 'replacement transaction underpriced' }
            }
            pending.dropped = true
          }
          sent.push(tx)
          return tx.hash
        }
        sent.push(tx)
        apply(tx)
        block++
        tx.blockNumber = block
        blocks.set(block, [tx.hash])
        return tx.hash
      }
      case 'eth_getTransactionByHash': {
        const tx = known(z.string().parse(params[0]))
        return tx ? txJson(tx) : null
      }
      case 'eth_getTransactionReceipt': {
        const tx = known(z.string().parse(params[0]))
        if (!tx || tx.blockNumber === null) return null
        return {
          transactionHash: tx.hash,
          transactionIndex: '0x0',
          blockHash: keccak256(toHex(tx.blockNumber)),
          blockNumber: toHex(tx.blockNumber),
          from: tx.from,
          to: tx.to ?? null,
          cumulativeGasUsed: '0x5208',
          gasUsed: '0x5208',
          effectiveGasPrice: toHex(baseFee + parseGwei('1')),
          contractAddress: null,
          logs: [],
          logsBloom: `0x${'0'.repeat(512)}`,
          status: tx.status === 'reverted' ? '0x0' : '0x1',
          type: '0x2',
        }
      }
      default:
        throw { code: -32601, message: `method ${method} not mocked` }
    }
  }

  async function answer({ id, method, params }: z.infer<typeof RpcRequest>) {
    try {
      return { jsonrpc: '2.0', id, result: await reply(method, params ?? []) }
    } catch (error) {
      return { jsonrpc: '2.0', id, error: error as object }
    }
  }

  const server = Bun.serve({
    port: 0,
    async fetch(req) {
      const body = z.union([RpcRequest, z.array(RpcRequest)]).parse(await req.json())
      return Response.json(Array.isArray(body) ? await Promise.all(body.map(answer)) : await answer(body))
    },
  })
  return {
    url: server.url.href,
    sent,
    balanceOf: (a: string) => eth.get(lower(a)) ?? 0n,
    tokenBalanceOf: (token: string, a: string) => tokenMap.get(lower(token))?.balances.get(lower(a)) ?? 0n,
    safe: (a: string) => safeMap.get(lower(a)),
    /** Changes a contract's code, as a broken or wrong network would have it. */
    setCode: (a: string, c: Hex) => code.set(lower(a), c),
    codeOf: (a: string) => code.get(lower(a)) ?? '0x',
    batchNonceOf: (a: string) => batchNonces.get(lower(a)) ?? 0n,
    nonceOf: (a: string) => nonces.get(lower(a)) ?? 0,
    /** RpcPay's record of a memo, if paid. */
    rpcPayment: (memo: string) => rpcPayments.get(lower(memo)),
    allowanceOf: (token: string, owner: string, spender: string) => tokenMap.get(lower(token))?.allowances.get(`${lower(owner)}:${lower(spender)}`) ?? 0n,
    /** With `mempool`: mines what's waiting, in one block. */
    mine,
    /** What waits in the mempool, by hash. */
    mempoolHashes: () => sent.filter((t) => t.blockNumber === null && !t.dropped).map((t) => t.hash),
    stop: () => server.stop(true),
  }
}
