import { getAddress, isAddress, isAddressEqual } from 'viem'
import type { SafeNetwork, SafeRecord, SafeSetup } from '@/types/safe'
import { logActivity } from '../activity-log'
import type { ChainName } from '../chains'
import { WalletError } from '../errors'
import { readStore, updateStore } from '../store'

// The Safe accounts ethnym knows, in safes.json: ones created here (with the
// setup that makes their address, so they can be deployed on any network) and
// ones imported by address.

export async function loadSafes(): Promise<SafeRecord[]> {
  return readStore<SafeRecord[]>('safes.json', [])
}

/** A Safe by name, address or id (any case). */
export async function findSafe(query: string): Promise<SafeRecord> {
  const q = query.trim()
  const safes = await loadSafes()
  const matches = safes.filter((s) => s.id === q || (isAddress(q, { strict: false }) && isAddressEqual(s.address as `0x${string}`, q as `0x${string}`)) || s.name.toLowerCase() === q.toLowerCase())
  if (matches.length === 1) return matches[0]!
  if (matches.length > 1) throw new WalletError('AMBIGUOUS_WALLET', `${matches.length} Safes match "${query}"`, { hint: 'Use the address instead.' })
  throw new WalletError('NOT_FOUND', `No Safe matches "${query}"`, { hint: 'Run `ethnym safe list`, or add one with `ethnym safe create` or `ethnym safe import`.' })
}

/** Adds a Safe. Its address must be new, and its name unique. */
export async function addSafe(input: { name: string; address: string; setup: SafeSetup | null; networks: Record<string, SafeNetwork> }): Promise<SafeRecord> {
  const name = input.name.trim()
  if (!name) throw new WalletError('INVALID_INPUT', 'A Safe needs a name')
  const record: SafeRecord = { id: crypto.randomUUID(), name, address: getAddress(input.address), setup: input.setup, networks: input.networks, createdAt: Date.now() }
  await updateStore<SafeRecord[]>('safes.json', [], (safes) => {
    const same = safes.find((s) => isAddressEqual(s.address as `0x${string}`, record.address as `0x${string}`))
    if (same) throw new WalletError('DUPLICATE', `${record.address} is already saved as ${same.name}`)
    if (safes.some((s) => s.name.toLowerCase() === name.toLowerCase())) throw new WalletError('DUPLICATE', `There's already a Safe named ${name}`)
    return [...safes, record]
  })
  return record
}

/** Records the Safe's status on a network. */
export async function setSafeNetwork(id: string, chain: ChainName, network: SafeNetwork): Promise<SafeRecord> {
  let updated: SafeRecord | undefined
  await updateStore<SafeRecord[]>('safes.json', [], (safes) =>
    safes.map((s) => {
      if (s.id !== id) return s
      updated = { ...s, networks: { ...s.networks, [chain]: network } }
      return updated
    }),
  )
  if (!updated) throw new WalletError('NOT_FOUND', 'That Safe is no longer saved')
  return updated
}

/** Forgets a Safe on this device. Nothing changes on-chain. */
export async function removeSafe(query: string): Promise<SafeRecord> {
  const safe = await findSafe(query)
  await updateStore<SafeRecord[]>('safes.json', [], (safes) => safes.filter((s) => s.id !== safe.id))
  await logActivity({ action: 'safe.remove', text: `Forgot the Safe ${safe.name} on this device: ${safe.address} (nothing changed on-chain)` })
  return safe
}
