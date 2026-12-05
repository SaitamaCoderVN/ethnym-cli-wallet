import { type Address, getAddress, type Hex, isAddressEqual, keccak256, slice, zeroAddress } from 'viem'
import { WalletError } from '../errors'
import { type Network, rpc } from '../network'
import { report } from '../progress'
import { SAFE_SLOTS, SENTINEL, safeAbi } from './abi'
import { KNOWN_FALLBACK_HANDLERS, KNOWN_SINGLETONS, SAFE_1_5_0, type SafeContract, type SafeVersion } from './deployments'

// What a Safe is like on one network, read over RPC: its implementation, owners,
// threshold, nonce, and anything that can act around the owners (modules) or
// block them (guards).

export type SafeState = {
  address: Address
  deployed: boolean
  version: SafeVersion | null
  /** The implementation behind the proxy (storage slot 0). */
  singleton: Address | null
  l2: boolean | null
  owners: Address[]
  threshold: number
  nonce: bigint
  /** Modules can move funds without the owners' signatures. */
  modules: Address[]
  guard: Address | null
  moduleGuard: Address | null
  fallbackHandler: Address | null
  /** Anything a signer should know: modules, guards, an unknown fallback handler. */
  warnings: string[]
}

const slotAddress = (word: Hex | undefined): Address | null => {
  if (!word || BigInt(word) === 0n) return null
  return getAddress(slice(word, 12, 32))
}

async function hasCode(network: Network, contract: SafeContract): Promise<boolean> {
  const code = await rpc(() => network.client.getCode({ address: contract.address }))
  return !!code && keccak256(code) === contract.codeHash
}

const verified = new Set<string>()

/**
 * Checks that the contracts a new Safe uses are on this network, with the
 * exact code ethnym expects. Without them, the predicted address would be a
 * place funds can arrive but never leave.
 */
export async function verifySafeContracts(network: Network): Promise<void> {
  const key = `${network.chainId}:${network.rpcUrl}`
  if (verified.has(key)) return
  report(`Checking Safe's contracts on ${network.chain}…`)
  const entries = Object.entries(SAFE_1_5_0) as [string, SafeContract][]
  const results = await Promise.all(entries.map(([, contract]) => hasCode(network, contract)))
  const missing = entries.filter((_, i) => !results[i]).map(([name, c]) => `${name} (${c.address})`)
  if (missing.length) {
    throw new WalletError('SAFE_UNSUPPORTED', `Safe's v1.5.0 contracts aren't on ${network.chain} as expected: ${missing.join(', ')}`, {
      hint: 'Check the RPC serves the right chain, or pick another network.',
    })
  }
  verified.add(key)
}

/** Reads a Safe on one network. A Safe that isn't deployed there comes back with `deployed: false`. */
export async function readSafeState(network: Network, address: Address): Promise<SafeState> {
  const { client } = network
  report(`Reading the Safe ${address} on ${network.chain}…`)
  const code = await rpc(() => client.getCode({ address }))
  const empty: SafeState = {
    address: getAddress(address),
    deployed: false,
    version: null,
    singleton: null,
    l2: null,
    owners: [],
    threshold: 0,
    nonce: 0n,
    modules: [],
    guard: null,
    moduleGuard: null,
    fallbackHandler: null,
    warnings: [],
  }
  if (!code || code === '0x') return empty

  const singleton = slotAddress(await rpc(() => client.getStorageAt({ address, slot: SAFE_SLOTS.singleton })))
  const known = singleton ? KNOWN_SINGLETONS.find((s) => isAddressEqual(s.address, singleton)) : undefined
  if (!singleton || !known) {
    throw new WalletError('SAFE_UNSUPPORTED', `${address} on ${network.chain} isn't a Safe ethnym knows${singleton ? `: its implementation is ${singleton}` : ''}`, {
      hint: 'ethnym works with Safe v1.3.0, v1.4.1 and v1.5.0.',
    })
  }
  if (!(await hasCode(network, known))) {
    throw new WalletError('SAFE_UNSUPPORTED', `The Safe implementation ${singleton} on ${network.chain} doesn't have the code ethnym expects`)
  }

  const read = <T>(functionName: 'getOwners' | 'getThreshold' | 'nonce') =>
    rpc(() => client.readContract({ address, abi: safeAbi, functionName }) as Promise<T>)
  const [owners, threshold, nonce, modulePage, guardWord, handlerWord, moduleGuardWord] = await Promise.all([
    read<readonly Address[]>('getOwners'),
    read<bigint>('getThreshold'),
    read<bigint>('nonce'),
    rpc(() => client.readContract({ address, abi: safeAbi, functionName: 'getModulesPaginated', args: [SENTINEL, 10n] })),
    rpc(() => client.getStorageAt({ address, slot: SAFE_SLOTS.guard })),
    rpc(() => client.getStorageAt({ address, slot: SAFE_SLOTS.fallbackHandler })),
    known.version === '1.5.0' ? rpc(() => client.getStorageAt({ address, slot: SAFE_SLOTS.moduleGuard })) : Promise.resolve(undefined),
  ])
  const modules = modulePage[0].map((m) => getAddress(m))
  const guard = slotAddress(guardWord)
  const moduleGuard = slotAddress(moduleGuardWord)
  const fallbackHandler = slotAddress(handlerWord)

  const warnings: string[] = []
  if (modules.length) {
    warnings.push(`${modules.length === 1 ? 'A module is' : `${modules.length}${modulePage[1] !== SENTINEL ? '+' : ''} modules are`} enabled (${modules.join(', ')}): a module can move funds without the signers`)
  }
  if (guard) warnings.push(`A guard (${guard}) checks every transaction, and can block them`)
  if (moduleGuard) warnings.push(`A module guard (${moduleGuard}) checks module transactions`)
  if (fallbackHandler && !KNOWN_FALLBACK_HANDLERS.some((h) => isAddressEqual(h.address, fallbackHandler))) {
    warnings.push(`The fallback handler (${fallbackHandler}) isn't one of Safe's standard ones`)
  }

  return {
    ...empty,
    deployed: true,
    version: known.version,
    singleton,
    l2: known.l2,
    owners: owners.map((o) => getAddress(o)),
    threshold: Number(threshold),
    nonce,
    modules,
    guard,
    moduleGuard,
    fallbackHandler: fallbackHandler && !isAddressEqual(fallbackHandler, zeroAddress) ? fallbackHandler : null,
    warnings,
  }
}
