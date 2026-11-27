import { type Address, BaseError, createPublicClient, formatUnits, getAddress, http, isAddress } from 'viem'
import { mainnet } from 'viem/chains'
import { normalize } from 'viem/ens'
import { type ChainName, chains, defaultRpcUrl } from './chains'
import { WalletError } from './errors'

export type BalanceRequest = {
  /** A 0x address or an ENS name. */
  target: string
  chain: ChainName
  /** RPC URL for `chain`. Defaults to zxstim-rpc. */
  rpcUrl?: string | undefined
}

export type Balance = {
  /** Checksummed address the balance belongs to. */
  address: Address
  /** The ENS name `address` was resolved from, if one was given. */
  ensName: string | null
  chain: ChainName
  chainId: number
  symbol: string
  /** Decimal string in the native unit, e.g. "1.5". */
  balance: string
  /** Integer string in wei. Amounts are strings so no precision is lost. */
  wei: string
}

export async function getBalance({ target, chain: chainName, rpcUrl }: BalanceRequest): Promise<Balance> {
  const chain = chains[chainName]
  const url = rpcUrl ?? defaultRpcUrl(chainName)
  // ENS lives on mainnet. Reuse a custom RPC only when it is a mainnet one.
  const { address, ensName } = await resolveTarget(target, chainName === 'ethereum' ? url : defaultRpcUrl('ethereum'))

  const client = createPublicClient({ chain, transport: http(url, { batch: true }) })
  const [chainId, wei] = await rpc(() => Promise.all([client.getChainId(), client.getBalance({ address })]))

  // A wrong --rpc for the chosen chain would otherwise report another chain's balance.
  if (chainId !== chain.id) {
    throw new WalletError('CHAIN_MISMATCH', `The RPC is on chain ${chainId}, but ${chainName} is chain ${chain.id}`, {
      hint: `Pass an RPC URL for ${chainName}, or drop --rpc to use the default.`,
    })
  }

  return {
    address,
    ensName,
    chain: chainName,
    chainId,
    symbol: chain.nativeCurrency.symbol,
    balance: formatUnits(wei, chain.nativeCurrency.decimals),
    wei: wei.toString(),
  }
}

async function resolveTarget(target: string, mainnetRpcUrl: string): Promise<{ address: Address; ensName: string | null }> {
  const input = target.trim()
  if (isAddress(input)) return { address: getAddress(input), ensName: null }

  if (/^0x[0-9a-fA-F]{40}$/.test(input)) {
    throw new WalletError('INVALID_TARGET', `${input} has an invalid checksum`, {
      hint: 'Check the address for typos, or pass it all lowercase to skip the checksum.',
    })
  }
  if (!input.includes('.')) {
    throw new WalletError('INVALID_TARGET', `"${input}" is not a 0x address or an ENS name`)
  }

  let name: string
  try {
    name = normalize(input)
  } catch {
    throw new WalletError('INVALID_TARGET', `"${input}" is not a valid ENS name`)
  }

  // Resolves the mainnet (coin type 60) address. Sending on L2s should resolve
  // the chain-specific address per ENSIP-19 instead.
  const client = createPublicClient({ chain: mainnet, transport: http(mainnetRpcUrl) })
  const address = await rpc(() => client.getEnsAddress({ name }))
  if (!address) throw new WalletError('ENS_NOT_FOUND', `${name} has no address set`)
  return { address, ensName: name }
}

/** Turns viem's transport and RPC errors into a retryable RPC_ERROR. */
async function rpc<T>(fn: () => Promise<T>): Promise<T> {
  try {
    return await fn()
  } catch (error) {
    if (error instanceof BaseError) throw new WalletError('RPC_ERROR', error.shortMessage, { retryable: true })
    throw error
  }
}
