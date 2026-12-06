import { createPublicClient, http } from 'viem'
import type { RpcEntry, WalletSettings } from '@/types/setting'
import { type ChainName, chainList, chainNames, chains, defaultRpcUrl, paidRpcUrl } from './chains'
import { WalletError } from './errors'
import { hostOf, report } from './progress'
import { addLog } from './logs'
import { readDoc, transact, writeDoc } from './store'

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
  /** Whether logs (logs.ts) are kept. Off unless turned on. */
  logs?: boolean
  /** Whether ethnym asks GitHub once a day for a newer release (update.ts). On unless turned off. */
  updateCheck?: boolean
  /** The address of the saved wallet that pays the gas for delegated wallets' batches (gas-station.ts), if one is set. */
  gasStation?: string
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
  let confirm = DEFAULT_CONFIRM
  updateSettings((settings) => {
    confirm = { ...DEFAULT_CONFIRM, ...settings.confirm, ...update }
    return { ...settings, confirm }
  })
  await addLog({ action: 'settings.change', text: `Set the agent's confirmation dialog: ${confirm.style}, enter presses ${confirm.defaultButton === 'sign' ? 'Sign' : 'Deny'}` })
  return confirm
}

const DEFAULTS: Settings = { rpcList: [], activeRpc: null, offlineMode: false }

export async function loadSettings(): Promise<Settings> {
  return readSettings()
}

function readSettings(): Settings {
  return { ...DEFAULTS, ...readDoc<Partial<Settings>>('settings', {}) }
}

/** Reads the settings, changes them and saves them, in one transaction. */
function updateSettings(change: (settings: Settings) => Settings): Settings {
  return transact(() => {
    const next = change(readSettings())
    writeDoc('settings', next)
    return next
  })
}

export async function defaultChain(): Promise<ChainName> {
  const { chain } = await loadSettings()
  return chain && chainNames.includes(chain) ? chain : 'ethereum'
}

export async function setDefaultChain(chain: ChainName): Promise<Settings> {
  const saved = updateSettings((s) => ({ ...s, chain }))
  await addLog({ action: 'settings.change', text: `Set the default chain to ${chain}` })
  return saved
}

export async function setInteractiveMode(ui: InteractiveMode): Promise<Settings> {
  const saved = updateSettings((s) => ({ ...s, ui }))
  await addLog({ action: 'settings.change', text: `Set \`ethnym\` to open the ${ui === 'app' ? 'full-screen app' : 'menus'}` })
  return saved
}

export async function setOfflineMode(offlineMode: boolean): Promise<Settings> {
  const saved = updateSettings((s) => ({ ...s, offlineMode }))
  await addLog({ action: 'settings.change', text: `Turned offline mode ${offlineMode ? 'on' : 'off'}` })
  return saved
}

/**
 * Turns logs on or off. Each switch is logged, so a gap in the logs
 * shows: "on" is its first entry after turning it on, "off" its last before.
 */
export async function setLogs(on: boolean): Promise<Settings> {
  const settings = readSettings()
  if (Boolean(settings.logs) === on) return settings
  if (!on) await addLog({ action: 'logs.off', text: 'Turned logs off' })
  const saved = updateSettings((s) => ({ ...s, logs: on }))
  if (on) await addLog({ action: 'logs.on', text: 'Turned logs on' })
  return saved
}

/** Turns the daily check for a newer release on or off. */
export async function setUpdateCheck(on: boolean): Promise<Settings> {
  const saved = updateSettings((s) => ({ ...s, updateCheck: on }))
  await addLog({ action: 'settings.change', text: `Turned the daily update check ${on ? 'on' : 'off'}` })
  return saved
}

/** Sets the gas station wallet (gas-station.ts) by address, or none. `text` is the log entry. */
export async function setGasStationAddress(address: string | null, text: string): Promise<Settings> {
  const saved = updateSettings((s) => {
    const next = { ...s }
    if (address) next.gasStation = address
    else delete next.gasStation
    return next
  })
  await addLog({ action: 'settings.change', text, ...(address ? { wallets: [address] } : {}) })
  return saved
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

/**
 * The RPC URL for a chain: an override (--rpc), the chain's active custom RPC,
 * or zxstim-rpc: its paid route when an account is signed in (rpc-account.ts),
 * else the free one. A paid URL holds the API key: show only its host.
 */
export async function rpcUrlFor(chain: ChainName, override?: string): Promise<string> {
  if (override) return override
  const custom = activeRpcFor(await loadSettings(), chains[chain].id)?.url
  if (custom) return custom
  const apiKey = readDoc<{ apiKey?: string } | null>('rpc-account', null)?.apiKey
  return apiKey ? paidRpcUrl(chain, apiKey) : defaultRpcUrl(chain)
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
  const chainId = chains[chain].id
  if (!readSettings().offlineMode) {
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
  updateSettings((s) => ({ ...s, rpcList: [...s.rpcList, entry] }))
  await addLog({ action: 'settings.change', text: `Added an RPC for ${chain}: ${hostOf(entry.url)}`, chain })
  return entry
}

/** Makes a saved RPC the active one for its chain. */
export async function selectRpc(query: string): Promise<RpcEntry> {
  let entry!: RpcEntry
  updateSettings((settings) => {
    entry = findRpc(settings, query)
    return entry.chainId === 1
      ? { ...settings, activeRpc: entry }
      : { ...settings, activeRpcs: { ...settings.activeRpcs, [String(entry.chainId)]: entry } }
  })
  const chain = chainList.find((c) => c.id === entry.chainId)?.name ?? `chain ${entry.chainId}`
  await addLog({ action: 'settings.change', text: `Switched ${chain} to the RPC ${hostOf(entry.url)}` })
  return entry
}

/** Goes back to zxstim-rpc for a chain. */
export async function resetRpc(chain: ChainName): Promise<void> {
  const chainId = chains[chain].id
  updateSettings((settings) => {
    const { [String(chainId)]: _removed, ...activeRpcs } = settings.activeRpcs ?? {}
    return { ...settings, activeRpc: chainId === 1 ? null : settings.activeRpc, activeRpcs }
  })
  await addLog({ action: 'settings.change', text: `Switched ${chain} back to the default RPC`, chain })
}

/** Deletes a saved RPC, and stops using it if it was active. */
export async function removeRpc(query: string): Promise<RpcEntry> {
  let entry!: RpcEntry
  updateSettings((settings) => {
    entry = findRpc(settings, query)
    const activeRpcs = Object.fromEntries(Object.entries(settings.activeRpcs ?? {}).filter(([, r]) => r.id !== entry.id))
    return {
      ...settings,
      rpcList: settings.rpcList.filter((r) => r.id !== entry.id),
      activeRpc: settings.activeRpc?.id === entry.id ? null : settings.activeRpc,
      activeRpcs,
    }
  })
  await addLog({ action: 'settings.change', text: `Removed the RPC ${hostOf(entry.url)}` })
  return entry
}
