import { createPublicClient, http } from 'viem'
import type { RpcEntry, WalletSettings } from '@/types/setting'
import { type ChainName, chainList, chainNames, chains, defaultRpcUrl } from './chains'
import { WalletError } from './errors'
import { hostOf, report } from './progress'
import { readStore, writeStore } from './store'

/**
 * The web wallet's "wallet-settings" (custom RPCs, offline mode), plus what a
 * multi-chain wallet needs: an active RPC per chain and a default chain. The
 * web wallet is mainnet-only, so `activeRpc` stays its mainnet RPC; other
 * chains' are in `activeRpcs`, which the web wallet ignores.
 */
export type Settings = WalletSettings & {
  /** Active custom RPC by chain id, for chains other than mainnet. */
  activeRpcs?: Record<string, RpcEntry>
  /** The chain commands and the UI use by default. */
  chain?: ChainName
  /** What `ethnym` with no arguments opens: the full-screen app, or the menus. */
  ui?: InteractiveMode
  /** How the ethnym agent's confirmation dialog (unlock --confirm) looks and behaves. */
  confirm?: Partial<ConfirmPrefs>
}

export type InteractiveMode = 'app' | 'menu'

export type ConfirmPrefs = {
  /**
   * The button enter presses. Deny by default, so a stray keypress can't approve
   * a payment; Sign makes enter approve.
   */
  defaultButton: 'deny' | 'sign'
  /**
   * macOS: a dialog (compact, with a caution icon), an alert (bigger, red
   * critical badge), or Touch ID (a finger, an Apple Watch or the Mac's
   * password approves; no button for enter to press).
   */
  style: ConfirmStyle
}

export type ConfirmStyle = 'dialog' | 'alert' | 'touchid'
export const CONFIRM_STYLES: readonly ConfirmStyle[] = ['dialog', 'alert', 'touchid']

export const DEFAULT_CONFIRM: ConfirmPrefs = { defaultButton: 'deny', style: 'dialog' }

export async function confirmPrefs(): Promise<ConfirmPrefs> {
  return { ...DEFAULT_CONFIRM, ...(await loadSettings()).confirm }
}

export async function setConfirmPrefs(update: Partial<ConfirmPrefs>): Promise<ConfirmPrefs> {
  if (update.style === 'touchid' && process.platform !== 'darwin') {
    throw new WalletError('TOUCHID_UNAVAILABLE', 'Touch ID confirmations are macOS only')
  }
  const settings = await loadSettings()
  const confirm = { ...DEFAULT_CONFIRM, ...settings.confirm, ...update }
  await saveSettings({ ...settings, confirm })
  return confirm
}

const DEFAULTS: Settings = { rpcList: [], activeRpc: null, offlineMode: false }

export async function loadSettings(): Promise<Settings> {
  return { ...DEFAULTS, ...(await readStore<Partial<Settings>>('settings.json', {})) }
}

async function saveSettings(settings: Settings): Promise<Settings> {
  await writeStore('settings.json', settings)
  return settings
}

export async function defaultChain(): Promise<ChainName> {
  const { chain } = await loadSettings()
  return chain && chainNames.includes(chain) ? chain : 'ethereum'
}

export async function setDefaultChain(chain: ChainName): Promise<Settings> {
  return saveSettings({ ...(await loadSettings()), chain })
}

export async function setInteractiveMode(ui: InteractiveMode): Promise<Settings> {
  return saveSettings({ ...(await loadSettings()), ui })
}

export async function setOfflineMode(offlineMode: boolean): Promise<Settings> {
  return saveSettings({ ...(await loadSettings()), offlineMode })
}

/**
 * Stops network access in offline mode: balances, ENS and broadcasting. Signing
 * still works, for an offline machine (see `ethnym send` and `ethnym broadcast`).
 */
export async function assertOnline(): Promise<void> {
  if ((await loadSettings()).offlineMode) {
    throw new WalletError('OFFLINE', 'Offline mode is on, so ethnym makes no network requests', {
      hint: 'Turn it off with `ethnym settings offline off`.',
    })
  }
}

export function activeRpcFor(settings: Settings, chainId: number): RpcEntry | null {
  if (chainId === 1) return settings.activeRpc?.chainId === 1 ? settings.activeRpc : null
  return settings.activeRpcs?.[String(chainId)] ?? null
}

/** The RPC URL for a chain: an override (--rpc), the chain's active custom RPC, or zxstim-rpc. */
export async function rpcUrlFor(chain: ChainName, override?: string): Promise<string> {
  if (override) return override
  return activeRpcFor(await loadSettings(), chains[chain].id)?.url ?? defaultRpcUrl(chain)
}

/** The web wallet's check for an RPC URL. Returns the problem, or null. */
export function validateUrl(url: string): string | null {
  if (!url.trim()) return 'RPC URL is required'
  try {
    const parsed = new URL(url.trim())
    if (!['http:', 'https:'].includes(parsed.protocol)) return 'RPC URL must use http or https'
  } catch {
    return 'Invalid URL'
  }
  return null
}

function findRpc(settings: Settings, query: string): RpcEntry {
  const q = query.trim().toLowerCase()
  const matches = settings.rpcList.filter((r) => r.id === query || r.url.toLowerCase() === q || r.name?.toLowerCase() === q)
  if (matches.length === 1) return matches[0]!
  if (matches.length > 1) throw new WalletError('AMBIGUOUS_WALLET', `${matches.length} RPCs match "${query}"`, { hint: 'Use its id.' })
  throw new WalletError('NOT_FOUND', `No saved RPC matches "${query}"`, { hint: 'Run `ethnym rpc list`.' })
}

/**
 * Saves a custom RPC for a chain. Unless offline, asks it for its chain id
 * first, so one chain's RPC can't be saved for another.
 */
export async function addRpc({ url, name, chain }: { url: string; name?: string | undefined; chain: ChainName }): Promise<RpcEntry> {
  const problem = validateUrl(url)
  if (problem) throw new WalletError('INVALID_INPUT', problem)
  const settings = await loadSettings()
  const chainId = chains[chain].id
  if (!settings.offlineMode) {
    report(`Checking that ${hostOf(url)} answers for ${chain}…`)
    let actual: number
    try {
      actual = await createPublicClient({ transport: http(url.trim(), { retryCount: 0, timeout: 10_000 }) }).getChainId()
    } catch {
      throw new WalletError('RPC_ERROR', `${url} didn't answer`, { retryable: true, hint: 'Check the URL, or add it in offline mode.' })
    }
    if (actual !== chainId) {
      const other = chainList.find((c) => c.id === actual)?.name ?? `chain ${actual}`
      throw new WalletError('CHAIN_MISMATCH', `That RPC is for ${other}, not ${chain}`, { hint: `Pass --chain for the RPC's chain.` })
    }
  }
  const entry: RpcEntry = { id: crypto.randomUUID(), ...(name?.trim() ? { name: name.trim() } : {}), url: url.trim(), chainId }
  await saveSettings({ ...settings, rpcList: [...settings.rpcList, entry] })
  return entry
}

/** Makes a saved RPC the active one for its chain. */
export async function useRpc(query: string): Promise<RpcEntry> {
  const settings = await loadSettings()
  const entry = findRpc(settings, query)
  await saveSettings(
    entry.chainId === 1
      ? { ...settings, activeRpc: entry }
      : { ...settings, activeRpcs: { ...settings.activeRpcs, [String(entry.chainId)]: entry } },
  )
  return entry
}

/** Goes back to zxstim-rpc for a chain. */
export async function resetRpc(chain: ChainName): Promise<void> {
  const settings = await loadSettings()
  const chainId = chains[chain].id
  const { [String(chainId)]: _removed, ...activeRpcs } = settings.activeRpcs ?? {}
  await saveSettings({ ...settings, activeRpc: chainId === 1 ? null : settings.activeRpc, activeRpcs })
}

/** Deletes a saved RPC, and stops using it if it was active. */
export async function removeRpc(query: string): Promise<RpcEntry> {
  const settings = await loadSettings()
  const entry = findRpc(settings, query)
  const activeRpcs = Object.fromEntries(Object.entries(settings.activeRpcs ?? {}).filter(([, r]) => r.id !== entry.id))
  await saveSettings({
    ...settings,
    rpcList: settings.rpcList.filter((r) => r.id !== entry.id),
    activeRpc: settings.activeRpc?.id === entry.id ? null : settings.activeRpc,
    activeRpcs,
  })
  return entry
}
