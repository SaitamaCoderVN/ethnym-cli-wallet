import {
  type Address,
  decodeFunctionData,
  encodeFunctionData,
  erc20Abi,
  erc721Abi,
  formatUnits,
  getAddress,
  type Hex,
  isAddressEqual,
  size,
  type TransactionSerializable,
  zeroAddress,
} from 'viem'
import { chainList } from '../chains'
import { decodeMessage, quoted } from '../message'
import { KNOWN_MULTI_SEND_CALL_ONLY, SAFE_1_5_0 } from '../safe/deployments'
import { decodeApproval, decodeExecTransaction, decodeMultiSend, type SafeTx, safeTxHashes } from '../safe/safe-tx'
import { decodeSafeDeployment, isStandardSetup, predictSafeAddress } from '../safe/setup'

type Hint = { symbol?: string | undefined; decimals?: number | undefined }

/**
 * What a transaction does, in words, worked out from the transaction itself.
 * The ethnym agent shows this before it signs, so a caller can't describe one
 * transaction and have another signed. Token amounts are raw units unless the
 * caller's hint for decimals and symbol is given, and the hint is labeled.
 */
export function describeTransaction(tx: TransactionSerializable, hint?: Hint): string[] {
  const chain = chainList.find((c) => c.id === tx.chainId)
  const network = chain ? `${chain.name} (chain ${tx.chainId})` : `chain ${tx.chainId ?? 'unknown'}`
  const native = chain?.nativeCurrency.symbol ?? 'ETH'
  // Checksummed, as everywhere else: parsed transactions carry lowercase addresses.
  const to = tx.to ? getAddress(tx.to) : undefined
  const lines = [`Network: ${network}`, ...describeCall(tx.chainId, { to, value: tx.value ?? 0n, data: tx.data }, hint)]
  const maxFee = tx.maxFeePerGas ?? tx.gasPrice
  if (maxFee !== undefined && tx.gas !== undefined) {
    lines.push(`Max network fee: ${formatUnits(maxFee * tx.gas, 18)} ${native}`)
  }
  return lines
}

/**
 * One call in words: a send, a token or NFT transfer, a Safe deployment, a
 * Safe transaction being executed, a batch, or a contract call.
 */
export function describeCall(chainId: number | undefined, call: { to: Address | undefined; value: bigint; data?: Hex | undefined }, hint?: Hint): string[] {
  const native = chainList.find((c) => c.id === chainId)?.nativeCurrency.symbol ?? 'ETH'
  const to = call.to ? getAddress(call.to) : undefined
  const data = call.data && call.data !== '0x' ? call.data : undefined
  const lines: string[] = []
  if (!data) {
    lines.push(`Send ${formatUnits(call.value, 18)} ${native}`, `To: ${to ?? '(contract creation)'}`)
    return lines
  }
  const known = decodeKnownCall(data)
  const message = known ? undefined : decodeMessage(data)
  if (known?.kind === 'erc20') {
    const amount =
      hint?.decimals !== undefined
        ? `${formatUnits(known.amount, hint.decimals)} ${hint.symbol ?? ''} (decimals as reported by the caller)`.trim()
        : `${known.amount} token units`
    lines.push(`Token transfer: ${amount}`, `To: ${known.to}`, `Token contract: ${to}`)
    describeExtra(known.extra, 'token contract', lines)
  } else if (known?.kind === 'erc721') {
    lines.push(`NFT transfer: token #${known.tokenId}`, `To: ${known.to}`, `Collection: ${to}`)
    if (known.data) lines.push(`Data for the recipient: ${known.data.slice(0, 10)}… (${size(known.data)} bytes)`)
    describeExtra(known.extra, 'collection', lines)
  } else if (message !== undefined) {
    // Text where a call would be: a message (message.ts). A contract would read it as a call; ethnym only sends these to addresses without code.
    lines.push(`Send ${formatUnits(call.value, 18)} ${native}`, `To: ${to ?? '(contract creation)'}`, `Message: ${quoted(message)}`)
    return lines
  } else if (to && describeSafeDeployment(to, data, lines)) {
    // Described.
  } else if (to && describeExec(chainId, to, data, lines)) {
    // Described.
  } else if (to && describeApproval(chainId, to, data, lines, hint)) {
    // Described.
  } else if (to && isMultiSendCallOnly(to) && describeBatch(chainId, data, lines)) {
    // Described.
  } else {
    lines.push(`Contract call to: ${to ?? '(contract creation)'}`, `Data: ${data.slice(0, 10)}… (${(data.length - 2) / 2} bytes)`)
  }
  if (call.value > 0n) lines.push(`Also sends ${formatUnits(call.value, 18)} ${native}`)
  return lines
}

/** A call to Safe's factory: which Safe it creates, and how. */
function describeSafeDeployment(to: Address, data: Hex, lines: string[]): boolean {
  if (!isAddressEqual(to, SAFE_1_5_0.factory.address)) return false
  const setup = decodeSafeDeployment(to, data)
  if (!setup) return false
  lines.push(
    `Creates a Safe account: ${predictSafeAddress(setup)}`,
    `Signers (${setup.threshold} of ${setup.owners.length} must sign):`,
    ...setup.owners.map((o) => `  ${o}`),
  )
  if (!isStandardSetup(setup)) lines.push(`WARNING: not ethnym's standard setup (it calls ${setup.to}, fallback handler ${setup.fallbackHandler})`)
  return true
}

/** execTransaction on a Safe: the Safe transaction it runs. */
function describeExec(chainId: number | undefined, safe: Address, data: Hex, lines: string[]): boolean {
  const exec = decodeExecTransaction(data)
  if (!exec) return false
  const signatures = Math.floor((exec.signatures.length - 2) / 130)
  lines.push(`Executes a transaction of the Safe ${safe} (${signatures} signature${signatures === 1 ? '' : 's'}):`)
  const inner = describeSafeTxCall(chainId, safe, exec.tx)
  lines.push(...inner.lines.map((l) => `  ${l}`), ...inner.problems.map((p) => `  WARNING: ${p}`))
  return true
}

/** approveHash on a Safe: the Safe transaction it approves, read from the call itself. */
function describeApproval(chainId: number | undefined, safe: Address, data: Hex, lines: string[], hint?: Hint): boolean {
  if (chainId === undefined) return false
  const approval = decodeApproval(chainId, safe, data)
  if (!approval) return false
  if (!approval.tx) {
    lines.push(`Approves a transaction of the Safe ${safe}, on-chain (approvals can't be withdrawn)`, `Safe tx hash: ${approval.safeTxHash}`, "WARNING: this transaction doesn't say what that hash stands for")
    return true
  }
  const inner = describeSafeTxCall(chainId, safe, approval.tx, hint)
  lines.push(
    `Approves a transaction of the Safe ${safe}, on-chain (approvals can't be withdrawn):`,
    `  Safe nonce: ${approval.tx.nonce}`,
    ...inner.lines.map((l) => `  ${l}`),
    ...inner.problems.map((p) => `  WARNING: ${p}`),
    `  Safe tx hash: ${approval.safeTxHash}`,
  )
  return true
}

/**
 * Why an approveHash transaction mustn't be signed: it approves a hash it
 * doesn't explain, or a Safe transaction that's unsafe. An approval can't be
 * withdrawn, so the agent refuses these. Empty for any other transaction.
 */
export function approvalProblems(tx: TransactionSerializable): string[] {
  if (!tx.to || !tx.data || tx.chainId === undefined) return []
  const approval = decodeApproval(tx.chainId, getAddress(tx.to), tx.data)
  if (!approval) return []
  if (!approval.tx) return [`It approves the Safe transaction ${approval.safeTxHash} without saying what that is`]
  return describeSafeTxCall(tx.chainId, getAddress(tx.to), approval.tx).problems
}

/** A batch through MultiSendCallOnly: each call in turn. */
function describeBatch(chainId: number | undefined, data: Hex, lines: string[]): boolean {
  const calls = decodeMultiSend(data)
  if (!calls) return false
  lines.push(`A batch of ${calls.length} calls, in order:`)
  calls.forEach((call, i) => {
    const described = call.operation === 0 ? describeCall(chainId, call) : [`Delegatecall to ${call.to} (MultiSendCallOnly refuses these)`]
    lines.push(...described.map((l, j) => `${j === 0 ? `${i + 1}.` : '  '} ${l}`))
  })
  return true
}

function isMultiSendCallOnly(address: Address): boolean {
  return KNOWN_MULTI_SEND_CALL_ONLY.some((c) => isAddressEqual(c.address, address))
}

/**
 * What a Safe transaction does, and what makes it unsafe to sign: a
 * delegatecall to anything but MultiSendCallOnly (it would run that code as
 * the Safe, which is how Safes get drained), or a gas refund (which pays the
 * executor from the Safe).
 */
export function describeSafeTxCall(chainId: number | undefined, safe: Address, tx: Omit<SafeTx, 'nonce'>, hint?: Hint): { lines: string[]; problems: string[] } {
  const problems: string[] = []
  let lines: string[]
  if (tx.operation === 1) {
    if (isMultiSendCallOnly(tx.to)) {
      lines = []
      if (!describeBatch(chainId, tx.data, lines)) problems.push(`It delegatecalls MultiSendCallOnly with data that isn't a batch`)
    } else {
      lines = [`Delegatecall to: ${tx.to}`, `Data: ${tx.data.slice(0, 10)}…`]
      problems.push(`It delegatecalls ${tx.to}: that contract's code would run as the Safe, with full control of it`)
    }
  } else if (isRejection(safe, tx)) {
    lines = ['Rejection: does nothing, and uses up this Safe nonce, so no other transaction at that nonce can run']
  } else {
    lines = describeCall(chainId, tx, hint)
    if (isAddressEqual(tx.to, safe) && tx.data !== '0x') lines.push('It changes the Safe itself (its signers, threshold, modules or settings)')
  }
  if (tx.gasPrice > 0n || tx.baseGas > 0n || !isAddressEqual(tx.gasToken, zeroAddress) || !isAddressEqual(tx.refundReceiver, zeroAddress)) {
    const receiver = isAddressEqual(tx.refundReceiver, zeroAddress) ? 'whoever executes it' : tx.refundReceiver
    problems.push(`It pays a gas refund from the Safe to ${receiver}`)
  }
  return { lines, problems }
}

/** Safe{Wallet}'s on-chain rejection: an empty call from the Safe to itself, which only uses up its nonce. */
export function isRejection(safe: Address, tx: Omit<SafeTx, 'nonce'>): boolean {
  return tx.operation === 0 && isAddressEqual(tx.to, safe) && tx.value === 0n && tx.data === '0x'
}

/** A Safe transaction an owner is asked to sign, in words, with its hashes to compare on another device. */
export function describeSafeTx(chainId: number, safe: Address, tx: SafeTx, hint?: Hint): { lines: string[]; problems: string[] } {
  const chain = chainList.find((c) => c.id === chainId)
  const { lines, problems } = describeSafeTxCall(chainId, safe, tx, hint)
  const hashes = safeTxHashes(safe, chainId, tx)
  return {
    lines: [
      `Safe: ${getAddress(safe)}`,
      `Network: ${chain ? `${chain.name} (chain ${chainId})` : `chain ${chainId}`}`,
      `Safe nonce: ${tx.nonce}`,
      ...lines,
      `Safe tx hash: ${hashes.safeTxHash}`,
    ],
    problems,
  }
}

/** Bytes after a transfer call: decoding ignores them, but the contract gets them too. */
function describeExtra(extra: Hex | undefined, contract: string, lines: string[]) {
  if (extra) lines.push(`WARNING: ${size(extra)} more bytes after the transfer, which the ${contract} gets too: ${extra.slice(0, 10)}…`)
}

/** A token or NFT transfer. `extra`: bytes after the call (decoding ignores them). `data`: safeTransferFrom's data argument. */
type KnownCall =
  | { kind: 'erc20'; to: Address; amount: bigint; extra?: Hex }
  | { kind: 'erc721'; to: Address; tokenId: bigint; data?: Hex; extra?: Hex }

function decodeKnownCall(data: Hex): KnownCall | undefined {
  try {
    const call = decodeFunctionData({ abi: erc20Abi, data })
    if (call.functionName === 'transfer') {
      return { kind: 'erc20', to: getAddress(call.args[0]), amount: call.args[1], ...extraBytes(data, encodeFunctionData({ abi: erc20Abi, functionName: 'transfer', args: call.args })) }
    }
  } catch {}
  try {
    const call = decodeFunctionData({ abi: erc721Abi, data })
    if (call.functionName === 'safeTransferFrom' || call.functionName === 'transferFrom') {
      const canonical = encodeFunctionData({ abi: erc721Abi, functionName: call.functionName, args: call.args } as never)
      const argument = call.args.length === 4 && call.args[3] !== '0x' ? { data: call.args[3] } : {}
      return { kind: 'erc721', to: getAddress(call.args[1]), tokenId: call.args[2], ...argument, ...extraBytes(data, canonical) }
    }
  } catch {}
  return undefined
}

/** What `data` has after the call's own encoding, if anything. */
function extraBytes(data: Hex, canonical: Hex): { extra?: Hex } {
  return data.length > canonical.length ? { extra: `0x${data.slice(canonical.length)}` } : {}
}
