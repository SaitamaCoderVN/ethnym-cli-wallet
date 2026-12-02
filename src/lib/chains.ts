import type { Chain } from 'viem'
import { arbitrum, arbitrumSepolia, base, baseSepolia, mainnet, sepolia } from 'viem/chains'

/** The chains zxstim-rpc serves, keyed by its `/rpc/{chain}` path segment. */
export const chains = {
  ethereum: mainnet,
  arbitrum,
  base,
  sepolia,
  'arbitrum-sepolia': arbitrumSepolia,
  'base-sepolia': baseSepolia,
} as const satisfies Record<string, Chain>

export type ChainName = keyof typeof chains

export const chainNames = Object.keys(chains) as [ChainName, ...ChainName[]]

export const DEFAULT_RPC_BASE = 'https://rpc.zxstim.com/rpc'

export function defaultRpcUrl(chain: ChainName): string {
  return `${DEFAULT_RPC_BASE}/${chain}`
}

/** Every supported chain, for lookups by chain id. */
export const chainList: Chain[] = Object.values(chains)
