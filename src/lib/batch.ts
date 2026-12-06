import {
  type Address,
  concatHex,
  decodeFunctionData,
  encodeAbiParameters,
  encodeFunctionData,
  getAddress,
  type Hex,
  isAddressEqual,
  keccak256,
  type LocalAccount,
  type TypedDataDefinition,
  pad,
  parseAbi,
  parseAbiParameters,
  zeroAddress,
  zeroHash,
} from 'viem'
import { type Delegate, delegateAt } from './delegates'
import { WalletError } from './errors'

// Batches: calls a delegated account signs, which another wallet (the gas
// station) sends to the account's own address and pays for. Calibur and
// Ambire each check the account's signature on-chain, then make the calls
// from the account. Simple7702Account can't: only the account itself or an
// ERC-4337 EntryPoint can make it act. Plain data and signing rules, with no
// network: the agent imports it. Encodings follow the deployed sources:
// Uniswap/calibur v1.1.0, and AmbireAccount7702 as verified on Sourcify.

export type BatchCall = { to: Address; value: bigint; data: Hex }

export type Batch = {
  /** The account that signs it, and whose code (its delegation) runs it. */
  account: Address
  /** The contract the account delegates to: Calibur or AmbireAccount7702. */
  delegate: Address
  chainId: number
  calls: BatchCall[]
  /** The account's batch nonce, in its contract's storage (not its transaction nonce). */
  nonce: bigint
  /** Calibur: the one wallet allowed to send it. Null for Ambire, where anyone can. */
  executor: Address | null
  /** Calibur: when it expires, in seconds since the epoch. Null for Ambire, whose batches don't. */
  deadline: bigint | null
}

/** A batch as JSON, for the agent: amounts as strings. */
export type BatchJson = Omit<Batch, 'calls' | 'nonce' | 'deadline'> & { calls: { to: Address; value: string; data: Hex }[]; nonce: string; deadline: string | null }

export function batchToJson(batch: Batch): BatchJson {
  return { ...batch, calls: batch.calls.map((c) => ({ ...c, value: c.value.toString() })), nonce: batch.nonce.toString(), deadline: batch.deadline?.toString() ?? null }
}

export function batchFromJson(json: BatchJson): Batch {
  return {
    account: getAddress(json.account),
    delegate: getAddress(json.delegate),
    chainId: json.chainId,
    calls: json.calls.map((c) => ({ to: getAddress(c.to), value: BigInt(c.value), data: c.data })),
    nonce: BigInt(json.nonce),
    executor: json.executor ? getAddress(json.executor) : null,
    deadline: json.deadline === null ? null : BigInt(json.deadline),
  }
}

/** Which kind of batch a delegate runs, or null when it can't run one sent by another wallet. */
export function batchKind(delegate: Address): 'calibur' | 'ambire' | null {
  const found = delegateAt(delegate)
  return found?.id === 'calibur' || found?.id === 'ambire' ? found.id : null
}

/** The delegates whose accounts can have their batches sent, and paid for, by another wallet. */
export function batchDelegate(delegate: Address): Delegate | undefined {
  return batchKind(delegate) ? delegateAt(delegate) : undefined
}

// ── Calibur ──────────────────────────────────────────────────────────────────

const caliburSignedAbi = parseAbi([
  'struct Call { address to; uint256 value; bytes data; }',
  'struct BatchedCall { Call[] calls; bool revertOnFailure; }',
  'struct SignedBatchedCall { BatchedCall batchedCall; uint256 nonce; bytes32 keyHash; address executor; uint256 deadline; }',
  'function execute(SignedBatchedCall signedBatchedCall, bytes wrappedSignature) payable',
])
/** The account itself running a batch: for estimating gas, from the account's address. */
const caliburOwnerAbi = parseAbi([
  'struct Call { address to; uint256 value; bytes data; }',
  'struct BatchedCall { Call[] calls; bool revertOnFailure; }',
  'function execute(BatchedCall batchedCall) payable',
])
export const caliburReadAbi = parseAbi([
  'function getSeq(uint256 key) view returns (uint256 seq)',
  'function eip712Domain() view returns (bytes1 fields, string name, string version, uint256 chainId, address verifyingContract, bytes32 salt, uint256[] extensions)',
])

/** The account's own key (Calibur's root key), as opposed to keys added to it. */
const ROOT_KEY_HASH = zeroHash

/**
 * Calibur's EIP-712 domain salt: its prefix (0 unless the account changed it,
 * which ethnym never does) above Calibur's own address. Checked on-chain
 * before signing.
 */
export function caliburSalt(delegate: Address): Hex {
  return pad(getAddress(delegate))
}

// ── Ambire ───────────────────────────────────────────────────────────────────

const ambireAbi = parseAbi([
  'struct Transaction { address to; uint256 value; bytes data; }',
  'function execute(Transaction[] calls, bytes signature) payable',
  'function executeBySender(Transaction[] calls) payable',
  'function nonce() view returns (uint256)',
])
export const ambireReadAbi = parseAbi(['function nonce() view returns (uint256)'])

/** Ambire's signature mode byte after r, s and v: the digest is used as signed (it's already EIP-712). */
const AMBIRE_MODE_UNPROTECTED = '0x00'

const tupleCalls = (calls: BatchCall[]) => calls.map((c) => ({ to: c.to, value: c.value, data: c.data }))

// ── Both ─────────────────────────────────────────────────────────────────────

/** What the account signs: EIP-712 typed data, as each contract hashes it. */
export function batchTypedData(batch: Batch): ReturnType<typeof caliburTypedData> | ReturnType<typeof ambireTypedData> {
  const kind = batchKind(batch.delegate)
  if (kind === 'calibur') return caliburTypedData(batch)
  if (kind === 'ambire') return ambireTypedData(batch)
  throw new WalletError('INVALID_INPUT', `${batch.delegate} doesn't run batches sent by another wallet`)
}

function caliburTypedData(batch: Batch) {
  return {
    domain: { name: 'Calibur', version: '1.0.0', chainId: batch.chainId, verifyingContract: batch.account, salt: caliburSalt(batch.delegate) },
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
      Call: [
        { name: 'to', type: 'address' },
        { name: 'value', type: 'uint256' },
        { name: 'data', type: 'bytes' },
      ],
    },
    primaryType: 'SignedBatchedCall',
    message: {
      batchedCall: { calls: tupleCalls(batch.calls), revertOnFailure: true },
      nonce: batch.nonce,
      keyHash: ROOT_KEY_HASH,
      executor: batch.executor ?? zeroAddress,
      deadline: batch.deadline ?? 0n,
    },
  } as const
}

function ambireTypedData(batch: Batch) {
  // Ambire signs over the calls twice: as typed data, and in a hash of (account, chain, nonce, calls).
  const hash = keccak256(
    encodeAbiParameters(parseAbiParameters('address, uint256, uint256, (address to, uint256 value, bytes data)[]'), [batch.account, BigInt(batch.chainId), batch.nonce, tupleCalls(batch.calls)]),
  )
  return {
    domain: { name: 'Ambire', version: '1', chainId: batch.chainId, verifyingContract: batch.account, salt: zeroHash },
    types: {
      AmbireExecuteAccountOp: [
        { name: 'account', type: 'address' },
        { name: 'chainId', type: 'uint256' },
        { name: 'nonce', type: 'uint256' },
        { name: 'calls', type: 'Transaction[]' },
        { name: 'hash', type: 'bytes32' },
      ],
      Transaction: [
        { name: 'to', type: 'address' },
        { name: 'value', type: 'uint256' },
        { name: 'data', type: 'bytes' },
      ],
    },
    primaryType: 'AmbireExecuteAccountOp',
    message: { account: batch.account, chainId: BigInt(batch.chainId), nonce: batch.nonce, calls: tupleCalls(batch.calls), hash },
  } as const
}

/** The call the gas station sends to the account: the batch and the account's signature on it. */
export function executeData(batch: Batch, signature: Hex): Hex {
  const kind = batchKind(batch.delegate)
  if (kind === 'calibur') {
    const { message } = caliburTypedData(batch)
    const wrappedSignature = encodeAbiParameters(parseAbiParameters('bytes, bytes'), [signature, '0x'])
    return encodeFunctionData({ abi: caliburSignedAbi, functionName: 'execute', args: [message, wrappedSignature] })
  }
  if (kind === 'ambire') {
    return encodeFunctionData({ abi: ambireAbi, functionName: 'execute', args: [tupleCalls(batch.calls), concatHex([signature, AMBIRE_MODE_UNPROTECTED])] })
  }
  throw new WalletError('INVALID_INPUT', `${batch.delegate} doesn't run batches sent by another wallet`)
}

/** The account running the calls itself (from its own address), which costs about the same less the signature check: for estimating gas. */
export function ownerExecuteData(delegate: Address, calls: BatchCall[]): Hex {
  const kind = batchKind(delegate)
  if (kind === 'calibur') return encodeFunctionData({ abi: caliburOwnerAbi, functionName: 'execute', args: [{ calls: tupleCalls(calls), revertOnFailure: true }] })
  if (kind === 'ambire') return encodeFunctionData({ abi: ambireAbi, functionName: 'executeBySender', args: [tupleCalls(calls)] })
  throw new WalletError('INVALID_INPUT', `${delegate} doesn't run batches sent by another wallet`)
}

/** A signed batch read back from the call that runs it, for describing it. */
export type DecodedBatch = {
  kind: 'calibur' | 'ambire'
  calls: BatchCall[]
  nonce: bigint | null
  executor: Address | null
  deadline: bigint | null
  /** Calibur: signed by a key added to the account, not by its own key. */
  addedKey: boolean
}

export function decodeExecute(data: Hex): DecodedBatch | undefined {
  try {
    const { args } = decodeFunctionData({ abi: caliburSignedAbi, data })
    const [signed] = args
    return {
      kind: 'calibur',
      calls: signed.batchedCall.calls.map((c) => ({ to: getAddress(c.to), value: c.value, data: c.data })),
      nonce: signed.nonce,
      executor: isAddressEqual(signed.executor, zeroAddress) ? null : getAddress(signed.executor),
      deadline: signed.deadline === 0n ? null : signed.deadline,
      addedKey: signed.keyHash !== ROOT_KEY_HASH,
    }
  } catch {
    // Not Calibur's.
  }
  try {
    const { functionName, args } = decodeFunctionData({ abi: ambireAbi, data })
    if (functionName !== 'execute') return undefined
    return { kind: 'ambire', calls: args[0].map((c) => ({ to: getAddress(c.to), value: c.value, data: c.data })), nonce: null, executor: null, deadline: null, addedKey: false }
  } catch {
    return undefined
  }
}

/** Not a real signature: for describing a batch, and estimating its gas, before it's signed. Same length as one. */
export const PLACEHOLDER_BATCH_SIGNATURE: Hex = `0x${'11'.repeat(64)}1b`

/** Why ethnym won't sign this batch. Empty when it will. */
export function batchProblems(signer: Address, batch: Batch): string[] {
  const problems: string[] = []
  const kind = batchKind(batch.delegate)
  if (!kind) problems.push(`${getAddress(batch.delegate)} isn't Calibur or AmbireAccount7702, which run batches sent by another wallet`)
  if (!isAddressEqual(batch.account, signer)) problems.push(`it's for ${getAddress(batch.account)}, not the signing account`)
  if (!batch.chainId) problems.push('it must name one chain')
  if (batch.calls.length === 0) problems.push('it has no calls')
  if (kind === 'calibur') {
    if (!batch.executor) problems.push('it must name the one wallet allowed to send it')
    if (!batch.deadline) problems.push('it must expire')
  }
  return problems
}

/** Signs a batch with a key, after checking it: the same way for the agent and for a password. */
export async function signBatchWith(account: LocalAccount, batch: Batch): Promise<Hex> {
  const problems = batchProblems(account.address, batch)
  if (problems.length) throw new WalletError('UNSAFE_TRANSACTION', `ethnym won't sign this batch: ${problems.join('; ')}`)
  // Typed as viem's general typed data: it can't infer its type parameters from a union of Calibur's and Ambire's.
  const typedData: TypedDataDefinition = batchTypedData(batch)
  return account.signTypedData(typedData)
}
