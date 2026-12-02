import {
  type Address,
  decodeFunctionData,
  erc20Abi,
  erc721Abi,
  formatUnits,
  getAddress,
  type TransactionSerializable,
} from 'viem'
import { chainList } from '../chains'

/**
 * What a transaction does, in words, worked out from the transaction itself.
 * The ethnym agent shows this before it signs, so a caller can't describe one
 * transaction and have another signed. Token amounts are raw units unless the
 * caller's hint for decimals and symbol is given, and the hint is labeled.
 */
export function describeTransaction(
  tx: TransactionSerializable,
  hint?: { symbol?: string | undefined; decimals?: number | undefined },
): string[] {
  const chain = chainList.find((c) => c.id === tx.chainId)
  const network = chain ? `${chain.name} (chain ${tx.chainId})` : `chain ${tx.chainId ?? 'unknown'}`
  const native = chain?.nativeCurrency.symbol ?? 'ETH'
  const lines: string[] = [`Network: ${network}`]
  // Checksummed, as everywhere else: parsed transactions carry lowercase addresses.
  const to = tx.to ? getAddress(tx.to) : undefined
  const value = tx.value ?? 0n

  const data = tx.data && tx.data !== '0x' ? tx.data : undefined
  if (!data) {
    lines.push(`Send ${formatUnits(value, 18)} ${native}`, `To: ${to ?? '(contract creation)'}`)
  } else {
    const call = decodeKnownCall(data)
    if (call?.kind === 'erc20') {
      const amount =
        hint?.decimals !== undefined
          ? `${formatUnits(call.amount, hint.decimals)} ${hint.symbol ?? ''} (decimals as reported by the caller)`.trim()
          : `${call.amount} token units`
      lines.push(`Token transfer: ${amount}`, `To: ${call.to}`, `Token contract: ${to}`)
    } else if (call?.kind === 'erc721') {
      lines.push(`NFT transfer: token #${call.tokenId}`, `To: ${call.to}`, `Collection: ${to}`)
    } else {
      lines.push(`Contract call to: ${to ?? '(contract creation)'}`, `Data: ${data.slice(0, 10)}… (${(data.length - 2) / 2} bytes)`)
    }
    if (value > 0n) lines.push(`Also sends ${formatUnits(value, 18)} ${native}`)
  }

  const maxFee = tx.maxFeePerGas ?? tx.gasPrice
  if (maxFee !== undefined && tx.gas !== undefined) {
    lines.push(`Max network fee: ${formatUnits(maxFee * tx.gas, 18)} ${native}`)
  }
  return lines
}

type KnownCall = { kind: 'erc20'; to: Address; amount: bigint } | { kind: 'erc721'; to: Address; tokenId: bigint }

function decodeKnownCall(data: `0x${string}`): KnownCall | undefined {
  try {
    const call = decodeFunctionData({ abi: erc20Abi, data })
    if (call.functionName === 'transfer') return { kind: 'erc20', to: getAddress(call.args[0]), amount: call.args[1] }
  } catch {}
  try {
    const call = decodeFunctionData({ abi: erc721Abi, data })
    if (call.functionName === 'safeTransferFrom' || call.functionName === 'transferFrom') {
      return { kind: 'erc721', to: getAddress(call.args[1]), tokenId: call.args[2] }
    }
  } catch {}
  return undefined
}
