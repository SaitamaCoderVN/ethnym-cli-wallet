import { type Address, BaseError, createPublicClient, getAddress, http, isAddress, type PublicClient } from 'viem'
import { mainnet } from 'viem/chains'
import { normalize } from 'viem/ens'
import { type ChainName, chains } from './chains'
import { WalletError } from './errors'
import { hostOf, report } from './progress'
import { assertOnline, rpcUrlFor } from './settings-store'

/** Turns viem's transport and RPC errors into a retryable RPC_ERROR. */
export async function rpc<T>(fn: () => Promise<T>): Promise<T> {
  try {
    return await fn()
  } catch (error) {
    if (error instanceof BaseError) throw new WalletError('RPC_ERROR', error.shortMessage, { retryable: true })
    throw error
  }
}

export type Network = { chain: ChainName; chainId: number; rpcUrl: string; client: PublicClient }

export type Speed = 'slow' | 'normal' | 'fast'
/** The web wallet's gas presets: 0.9×, 1× and 1.1× the network's fee. */
export const SPEED_PERCENT: Record<Speed, bigint> = { slow: 90n, normal: 100n, fast: 110n }

/** Gas estimates fail when the transaction would revert: say so, with the reason. */
export async function estimate<T>(fn: () => Promise<T>): Promise<T> {
  try {
    return await fn()
  } catch (error) {
    if (error instanceof BaseError && /revert|execution/i.test(error.shortMessage + (error.details ?? ''))) {
      throw new WalletError('TX_REVERTED', `This transaction would fail: ${error.shortMessage}`)
    }
    return rpc(() => Promise.reject(error))
  }
}

let pollingInterval: number | undefined

/** For tests: how often waiting for a transaction polls, in ms. undefined puts viem's back (4 s). */
export function setPollingInterval(ms: number | undefined): void {
  pollingInterval = ms
}

/**
 * A client for a chain, on its RPC (an override, the chain's custom RPC, or
 * zxstim-rpc), after checking the RPC really serves that chain: a wrong one
 * would report another chain's balances. Fails in offline mode.
 */
export async function connect(chain: ChainName, rpcOverride?: string): Promise<Network> {
  await assertOnline()
  const rpcUrl = await rpcUrlFor(chain, rpcOverride)
  const client = createPublicClient({
    chain: chains[chain],
    transport: http(rpcUrl, { batch: true }),
    ...(pollingInterval ? { pollingInterval } : {}),
  }) as PublicClient
  report(`Connecting to ${hostOf(rpcUrl)} (${chains[chain].name})…`)
  const chainId = await rpc(() => client.getChainId())
  if (chainId !== chains[chain].id) {
    throw new WalletError('CHAIN_MISMATCH', `The RPC is on chain ${chainId}, but ${chain} is chain ${chains[chain].id}`, {
      hint: `Use an RPC for ${chain}: drop --rpc, or check \`ethnym rpc list\`.`,
    })
  }
  return { chain, chainId, rpcUrl, client }
}

export type Target = { address: Address; ensName: string | null; walletLabel: string | null }

/**
 * An address from what someone typed: a 0x address, an ENS name (resolved on
 * mainnet), or the label of a saved wallet. `findWallet` looks labels up.
 */
export async function resolveTarget(
  target: string,
  {
    mainnetRpcUrl,
    findWallet,
  }: { mainnetRpcUrl?: string | undefined; findWallet?: (label: string) => Promise<{ address: string; label: string } | undefined> } = {},
): Promise<Target> {
  const input = target.trim()
  if (isAddress(input)) return { address: getAddress(input), ensName: null, walletLabel: null }

  if (/^0x[0-9a-fA-F]{40}$/.test(input)) {
    throw new WalletError('INVALID_TARGET', `${input} has an invalid checksum`, {
      hint: 'Check the address for typos, or pass it all lowercase to skip the checksum.',
    })
  }
  if (!input.includes('.')) {
    const wallet = await findWallet?.(input)
    if (wallet) return { address: getAddress(wallet.address), ensName: null, walletLabel: wallet.label }
    throw new WalletError('INVALID_TARGET', `"${input}" is not a 0x address, an ENS name or a saved wallet`)
  }

  let name: string
  try {
    name = normalize(input)
  } catch {
    throw new WalletError('INVALID_TARGET', `"${input}" is not a valid ENS name`)
  }

  await assertOnline()
  report(`Looking up ${name} on ENS…`)
  // Resolves the mainnet (coin type 60) address. Sending on L2s should resolve
  // the chain-specific address per ENSIP-19 instead.
  const client = createPublicClient({ chain: mainnet, transport: http(mainnetRpcUrl ?? (await rpcUrlFor('ethereum'))) })
  const address = await rpc(() => client.getEnsAddress({ name }))
  if (!address) throw new WalletError('ENS_NOT_FOUND', `${name} has no address set`)
  return { address, ensName: name, walletLabel: null }
}
