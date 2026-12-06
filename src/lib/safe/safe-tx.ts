import {
  type Address,
  concat,
  decodeAbiParameters,
  decodeFunctionData,
  encodeAbiParameters,
  encodeFunctionData,
  encodePacked,
  getAddress,
  type Hex,
  hashDomain,
  hashStruct,
  hashTypedData,
  hexToBigInt,
  hexToNumber,
  isAddressEqual,
  pad,
  recoverAddress,
  size,
  slice,
  toFunctionSelector,
  zeroAddress,
} from 'viem'
import type { SafeSetup } from '@/types/safe'
import { WalletError } from '../errors'
import { multiSendAbi, safeAbi } from './abi'
import { SAFE_1_5_0 } from './deployments'
import { safeDeploymentCall } from './setup'

// A Safe transaction: what the owners sign (EIP-712 typed data, the same since
// v1.3.0), how their signatures are packed, and the calls that execute it.

/** 0: call. 1: delegatecall, which runs another contract's code as the Safe. */
export type SafeOperation = 0 | 1

export type SafeTx = {
  to: Address
  value: bigint
  data: Hex
  operation: SafeOperation
  safeTxGas: bigint
  baseGas: bigint
  gasPrice: bigint
  gasToken: Address
  refundReceiver: Address
  nonce: bigint
}

/** A Safe transaction as JSON: numbers as decimal strings. For the agent's socket and files. */
export type SafeTxJson = { [K in keyof SafeTx]: K extends 'operation' ? number : string }

export const SAFE_TX_TYPES = {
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

/** A plain call from the Safe: no delegatecall, no gas refund, the executor pays the fee. */
export function plainSafeTx(call: { to: Address; value: bigint; data?: Hex | undefined }, nonce: bigint): SafeTx {
  return {
    to: getAddress(call.to),
    value: call.value,
    data: call.data ?? '0x',
    operation: 0,
    safeTxGas: 0n,
    baseGas: 0n,
    gasPrice: 0n,
    gasToken: zeroAddress,
    refundReceiver: zeroAddress,
    nonce,
  }
}

/** What an owner signs: SafeTx typed data, with the Safe and the chain as the domain. */
export function safeTxTypedData(safe: Address, chainId: number, tx: SafeTx) {
  return {
    domain: { chainId, verifyingContract: getAddress(safe) },
    types: SAFE_TX_TYPES,
    primaryType: 'SafeTx' as const,
    message: tx,
  }
}

/** The three hashes a signer can compare with another device or a hardware wallet. */
export function safeTxHashes(safe: Address, chainId: number, tx: SafeTx): { safeTxHash: Hex; domainHash: Hex; messageHash: Hex } {
  const typed = safeTxTypedData(safe, chainId, tx)
  return {
    safeTxHash: hashTypedData(typed),
    domainHash: hashDomain({
      domain: { chainId: BigInt(chainId), verifyingContract: typed.domain.verifyingContract },
      types: { EIP712Domain: [{ name: 'chainId', type: 'uint256' }, { name: 'verifyingContract', type: 'address' }] },
    }),
    messageHash: hashStruct({ data: tx, primaryType: 'SafeTx', types: SAFE_TX_TYPES }),
  }
}

export function safeTxToJson(tx: SafeTx): SafeTxJson {
  return {
    to: tx.to,
    value: tx.value.toString(),
    data: tx.data,
    operation: tx.operation,
    safeTxGas: tx.safeTxGas.toString(),
    baseGas: tx.baseGas.toString(),
    gasPrice: tx.gasPrice.toString(),
    gasToken: tx.gasToken,
    refundReceiver: tx.refundReceiver,
    nonce: tx.nonce.toString(),
  }
}

/** A Safe transaction's address field from JSON. */
function addressField(value: unknown, field: string): Address {
  if (typeof value !== 'string' || !/^0x[0-9a-fA-F]{40}$/.test(value)) throw new WalletError('INVALID_INPUT', `The Safe transaction's ${field} isn't an address`)
  return getAddress(value)
}

/** A Safe transaction's whole-number field from JSON (a decimal string). */
function uintField(value: unknown, field: string): bigint {
  if (typeof value !== 'string' || !/^\d+$/.test(value)) throw new WalletError('INVALID_INPUT', `The Safe transaction's ${field} isn't a whole number`)
  return BigInt(value)
}

/** Parses a Safe transaction from JSON, checking every field. */
export function safeTxFromJson(json: SafeTxJson): SafeTx {
  if (typeof json.data !== 'string' || !/^0x([0-9a-fA-F]{2})*$/.test(json.data)) throw new WalletError('INVALID_INPUT', "The Safe transaction's data isn't hex")
  if (json.operation !== 0 && json.operation !== 1) throw new WalletError('INVALID_INPUT', "The Safe transaction's operation must be 0 or 1")
  return {
    to: addressField(json.to, 'to'),
    value: uintField(json.value, 'value'),
    data: json.data as Hex,
    operation: json.operation,
    safeTxGas: uintField(json.safeTxGas, 'safeTxGas'),
    baseGas: uintField(json.baseGas, 'baseGas'),
    gasPrice: uintField(json.gasPrice, 'gasPrice'),
    gasToken: addressField(json.gasToken, 'gasToken'),
    refundReceiver: addressField(json.refundReceiver, 'refundReceiver'),
    nonce: uintField(json.nonce, 'nonce'),
  }
}

export type OwnerSignature = { signer: Address; signature: Hex }

/**
 * Packs the signatures for execTransaction, 65 bytes each, sorted by owner
 * address, ascending:
 * - owners' ECDSA signatures (r, s, v with v 27 or 28), each checked to recover
 *   to its signer over `safeTxHash`;
 * - `approved` owners: an "approved hash" entry (r = the owner, s = 0, v = 1).
 *   The Safe accepts one when that owner approved the hash on-chain
 *   (approveHash) or is the one sending execTransaction. These are only ever
 *   built here from what the chain shows, never taken from a caller.
 */
export async function packSignatures(safeTxHash: Hex, signatures: OwnerSignature[], approved: Address[] = []): Promise<Hex> {
  for (const { signer, signature } of signatures) {
    if (size(signature) !== 65) throw new WalletError('INVALID_INPUT', `The signature from ${signer} isn't 65 bytes`)
    const v = hexToNumber(slice(signature, 64, 65))
    if (v !== 27 && v !== 28) throw new WalletError('INVALID_INPUT', `The signature from ${signer} isn't a plain ECDSA signature`)
    const recovered = await recoverAddress({ hash: safeTxHash, signature })
    if (!isAddressEqual(recovered, signer)) throw new WalletError('INVALID_SECRET', `The signature for ${signer} was made by ${recovered}`)
  }
  const entries = [
    ...signatures,
    ...approved
      .filter((owner, i) => !signatures.some((s) => isAddressEqual(s.signer, owner)) && approved.findIndex((o) => isAddressEqual(o, owner)) === i)
      .map((owner) => ({ signer: getAddress(owner), signature: concat([pad(owner), pad('0x00'), '0x01']) })),
  ]
  const sorted = entries.toSorted((a, b) => (hexToBigInt(a.signer) < hexToBigInt(b.signer) ? -1 : 1))
  return sorted.length ? concat(sorted.map((s) => s.signature)) : '0x'
}

/** execTransaction on the Safe, as the call an executor sends. */
export function execTransactionCall(safe: Address, tx: SafeTx, signatures: Hex): { to: Address; value: bigint; data: Hex } {
  return {
    to: getAddress(safe),
    value: 0n,
    data: encodeFunctionData({
      abi: safeAbi,
      functionName: 'execTransaction',
      args: [tx.to, tx.value, tx.data, tx.operation, tx.safeTxGas, tx.baseGas, tx.gasPrice, tx.gasToken, tx.refundReceiver, signatures],
    }),
  }
}

/** Reads execTransaction calldata back into the Safe transaction and its signatures. */
export function decodeExecTransaction(data: Hex): { tx: Omit<SafeTx, 'nonce'>; signatures: Hex } | undefined {
  try {
    const call = decodeFunctionData({ abi: safeAbi, data })
    if (call.functionName !== 'execTransaction') return undefined
    const [to, value, txData, operation, safeTxGas, baseGas, gasPrice, gasToken, refundReceiver, signatures] = call.args
    return {
      tx: { to: getAddress(to), value, data: txData, operation: operation as SafeOperation, safeTxGas, baseGas, gasPrice, gasToken: getAddress(gasToken), refundReceiver: getAddress(refundReceiver) },
      signatures,
    }
  } catch {
    return undefined
  }
}

/** The signers a packed signature list claims (each 65-byte part recovered over `safeTxHash`). Contract and approved-hash signatures are named by their owner field. */
export async function packedSigners(safeTxHash: Hex, signatures: Hex): Promise<Address[]> {
  const signers: Address[] = []
  for (let at = 0; at + 65 <= size(signatures); at += 65) {
    const part = slice(signatures, at, at + 65)
    const v = hexToNumber(slice(part, 64, 65))
    if (v === 0 || v === 1) signers.push(getAddress(slice(part, 12, 32)))
    else if (v === 27 || v === 28) signers.push(await recoverAddress({ hash: safeTxHash, signature: part }).catch(() => zeroAddress))
    else break
  }
  return signers
}

export type MultiSendCall = { operation: SafeOperation; to: Address; value: bigint; data: Hex }

/** MultiSend's packed list: operation (1 byte), to (20), value (32), data length (32), data. */
export function encodeMultiSend(calls: MultiSendCall[]): Hex {
  const packed = concat(
    calls.map((c) => encodePacked(['uint8', 'address', 'uint256', 'uint256', 'bytes'], [c.operation, c.to, c.value, BigInt(size(c.data)), c.data])),
  )
  return encodeFunctionData({ abi: multiSendAbi, functionName: 'multiSend', args: [packed] })
}

/** Reads multiSend calldata back into its calls, or undefined if it isn't one. */
export function decodeMultiSend(data: Hex): MultiSendCall[] | undefined {
  try {
    const call = decodeFunctionData({ abi: multiSendAbi, data })
    const packed = call.args[0]
    const calls: MultiSendCall[] = []
    let at = 0
    while (at < size(packed)) {
      const operation = hexToNumber(slice(packed, at, at + 1))
      const to = getAddress(slice(packed, at + 1, at + 21))
      const value = hexToBigInt(slice(packed, at + 21, at + 53))
      const length = Number(hexToBigInt(slice(packed, at + 53, at + 85)))
      const callData = length ? slice(packed, at + 85, at + 85 + length) : '0x'
      if (operation !== 0 && operation !== 1) return undefined
      calls.push({ operation, to, value, data: callData })
      at += 85 + length
    }
    return calls
  } catch {
    return undefined
  }
}

/**
 * Deploys a Safe and executes its first transaction in one go: the executor
 * calls MultiSendCallOnly (a plain call, not a delegatecall), which calls the
 * factory and then the new Safe. All signatures must be ECDSA, since the Safe
 * sees MultiSendCallOnly as the sender. This is Safe{Wallet}'s "pay later".
 */
export function deployAndExecuteCall(setup: SafeSetup, safe: Address, tx: SafeTx, signatures: Hex): { to: Address; value: bigint; data: Hex } {
  const deploy = safeDeploymentCall(setup)
  const exec = execTransactionCall(safe, tx, signatures)
  return {
    to: SAFE_1_5_0.multiSendCallOnly.address,
    value: 0n,
    data: encodeMultiSend([
      { operation: 0, to: deploy.to, value: 0n, data: deploy.data },
      { operation: 0, to: exec.to, value: 0n, data: exec.data },
    ]),
  }
}

// On-chain approvals. A signer approves a Safe transaction with the Safe's own
// approveHash, from their wallet. ethnym appends the whole Safe transaction
// (ABI-encoded, nonce included) after approveHash's argument: Solidity ignores
// trailing calldata, so the Safe only sees approveHash(hash), while anyone who
// has the approval's transaction can read what was approved and check it
// hashes to the approved hash. No server holds the proposal; the chain does.

const SAFE_TX_PARAMS = [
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
] as const

export const APPROVE_HASH_SELECTOR = toFunctionSelector('approveHash(bytes32)')

/** approveHash on the Safe, with the Safe transaction it approves appended. */
export function approvalCall(safe: Address, chainId: number, tx: SafeTx): { to: Address; value: bigint; data: Hex } {
  const { safeTxHash } = safeTxHashes(safe, chainId, tx)
  return {
    to: getAddress(safe),
    value: 0n,
    data: concat([
      encodeFunctionData({ abi: safeAbi, functionName: 'approveHash', args: [safeTxHash] }),
      encodeAbiParameters(SAFE_TX_PARAMS, [tx.to, tx.value, tx.data, tx.operation, tx.safeTxGas, tx.baseGas, tx.gasPrice, tx.gasToken, tx.refundReceiver, tx.nonce]),
    ]),
  }
}

/**
 * Reads an approveHash call to `safe`: the approved hash and, when the call
 * carries a Safe transaction that hashes to it, that transaction. `tx` is null
 * when there's nothing readable: a bare approveHash (from another app), or a
 * transaction that doesn't match the hash. Undefined if it isn't approveHash.
 */
export function decodeApproval(chainId: number, safe: Address, data: Hex): { safeTxHash: Hex; tx: SafeTx | null } | undefined {
  if (size(data) < 36 || slice(data, 0, 4).toLowerCase() !== APPROVE_HASH_SELECTOR) return undefined
  const safeTxHash = slice(data, 4, 36).toLowerCase() as Hex
  if (size(data) === 36) return { safeTxHash, tx: null }
  try {
    const [to, value, txData, operation, safeTxGas, baseGas, gasPrice, gasToken, refundReceiver, nonce] = decodeAbiParameters(SAFE_TX_PARAMS, slice(data, 36))
    if (operation !== 0 && operation !== 1) return { safeTxHash, tx: null }
    const tx: SafeTx = { to: getAddress(to), value, data: txData, operation, safeTxGas, baseGas, gasPrice, gasToken: getAddress(gasToken), refundReceiver: getAddress(refundReceiver), nonce }
    return safeTxHashes(safe, chainId, tx).safeTxHash.toLowerCase() === safeTxHash ? { safeTxHash, tx } : { safeTxHash, tx: null }
  } catch {
    return { safeTxHash, tx: null }
  }
}
