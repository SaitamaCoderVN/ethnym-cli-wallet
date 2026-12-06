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

/** zxstim-rpc: the RPC every chain uses without a custom one, free or with credits (rpc-account.ts). */
export const RPC_SERVER = 'https://rpc.zxstim.com'

let rpcServer = RPC_SERVER

/** For tests: another zxstim-rpc, such as a local stand-in. null puts the real one back. */
export function setRpcServer(url: string | null): void {
  rpcServer = (url ?? RPC_SERVER).replace(/\/+$/, '')
}

/** The zxstim-rpc in use: https://rpc.zxstim.com, unless a test changed it. */
export function rpcServerUrl(): string {
  return rpcServer
}

/** The chain's free RPC on zxstim-rpc: https://rpc.zxstim.com/rpc/{chain}. */
export function defaultRpcUrl(chain: ChainName): string {
  return `${rpcServer}/rpc/${chain}`
}

/**
 * The chain's paid RPC: the free URL with an API key after it, spending that
 * key's account's credits. Holds the key: never show it, log it or put it in
 * an error message; show defaultRpcUrl instead.
 */
export function paidRpcUrl(chain: ChainName, apiKey: string): string {
  return `${defaultRpcUrl(chain)}/${apiKey}`
}

/** Every supported chain, for lookups by chain id. */
export const chainList: Chain[] = Object.values(chains)
