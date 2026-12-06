import { createContext, type ReactNode, useCallback, useContext, useEffect, useMemo, useRef, useState } from 'react'
import { forgetSessionSecrets } from '@/lib/session-secrets'
import type { Wallet } from '@/types/wallet'
import type { getBalance } from '../lib/balance'
import type { ChainName } from '../lib/chains'
import { defaultChain, loadSettings, setDefaultChain, setOfflineMode } from '../lib/settings-store'
import { availableUpdate } from '../lib/update'
import { deselectWallet, loadState, loadWallets, selectedWallet, selectWallet } from '../lib/wallets'
import { errorText } from './util'

/**
 * What every panel shares: saved wallets, the selection, the session wallet
 * (a hidden or Shamir wallet, held in memory for as long as the UI runs and
 * never saved), the chain and offline mode. `refresh` reloads them after a
 * change; panels that show chain data reload on `revision`. `fail` shows a
 * failure no panel caught on the app's problem line, until the next key.
 */
export type AppState = {
  revision: number
  refresh: () => void
  wallets: Wallet[]
  /** The selected saved wallet. */
  stored: Wallet | null
  /** A hidden or Shamir wallet open for this session. */
  session: Wallet | null
  /** What commands act on: the session wallet if one is open, else the selected one. */
  active: Wallet | null
  /** Opens a session wallet, or closes it (forgetting its secrets) with null. */
  openSession: (wallet: Wallet | null) => void
  /** Selects a saved wallet (null: none), closing any session wallet. */
  select: (wallet: Wallet | null) => Promise<void>
  chain: ChainName
  setChain: (chain: ChainName) => Promise<void>
  offline: boolean
  setOffline: (offline: boolean) => Promise<void>
  /** A newer ethnym the last update check found, if any. */
  update: string | undefined
  /** What last failed outside a panel's own status line, until the next key. */
  problem: string | undefined
  /** Shows a failure on the problem line: for async work nothing else catches. */
  fail: (error: unknown) => void
  dismissProblem: () => void
  /** Balance lookup. Tests pass a fake. */
  lookup?: typeof getBalance | undefined
}

const AppStateContext = createContext<AppState | null>(null)

export function useAppState(): AppState {
  const state = useContext(AppStateContext)
  if (!state) throw new Error('useAppState outside AppStateProvider')
  return state
}

export function AppStateProvider({ children, lookup }: { children: ReactNode; lookup?: typeof getBalance | undefined }) {
  const [revision, setRevision] = useState(0)
  const [wallets, setWallets] = useState<Wallet[]>([])
  const [stored, setStored] = useState<Wallet | null>(null)
  const [session, setSession] = useState<Wallet | null>(null)
  const [chain, setChainState] = useState<ChainName>('ethereum')
  const [offline, setOfflineState] = useState(false)
  const [problem, setProblem] = useState<string>()
  const [update, setUpdate] = useState<string>()

  const fail = useCallback((error: unknown) => setProblem(errorText(error)), [])
  const dismissProblem = useCallback(() => setProblem(undefined), [])
  // Reads what every panel shares. A slower earlier read that ends after a newer one is dropped.
  const reads = useRef(0)
  const load = useCallback(async () => {
    const id = ++reads.current
    const [list, state, settings, chainName] = await Promise.all([loadWallets(), loadState(), loadSettings(), defaultChain()])
    if (id !== reads.current) return
    setWallets(list)
    setStored(selectedWallet(list, state) ?? null)
    setChainState(chainName)
    setOfflineState(settings.offlineMode)
    setUpdate(availableUpdate())
  }, [])
  useEffect(() => {
    load().catch(fail)
  }, [load, fail])
  // After a change: read it all again, and panels reload on the new revision.
  const refresh = useCallback(() => {
    setRevision((r) => r + 1)
    load().catch(fail)
  }, [load, fail])

  const openSession = useCallback((wallet: Wallet | null) => {
    setSession((current) => {
      // Switching a Shamir wallet's account keeps its id, and its secret.
      if (current && current.id !== wallet?.id) forgetSessionSecrets(current.id)
      return wallet
    })
  }, [])

  const select = useCallback(
    async (wallet: Wallet | null) => {
      openSession(null)
      if (wallet) await selectWallet(wallet.id)
      else await deselectWallet()
      refresh()
    },
    [openSession, refresh],
  )

  const setChain = useCallback(
    async (next: ChainName) => {
      await setDefaultChain(next)
      setChainState(next)
      refresh()
    },
    [refresh],
  )

  const setOffline = useCallback(
    async (next: boolean) => {
      await setOfflineMode(next)
      setOfflineState(next)
      refresh()
    },
    [refresh],
  )

  const value = useMemo<AppState>(
    () => ({
      revision,
      refresh,
      wallets,
      stored,
      session,
      active: session ?? stored,
      openSession,
      select,
      chain,
      setChain,
      offline,
      setOffline,
      update,
      problem,
      fail,
      dismissProblem,
      lookup,
    }),
    [revision, refresh, wallets, stored, session, openSession, select, chain, setChain, offline, setOffline, update, problem, fail, dismissProblem, lookup],
  )
  return <AppStateContext.Provider value={value}>{children}</AppStateContext.Provider>
}

/** What a panel's body gets from the app. */
export type PanelApi = {
  /** The panel has the keys. */
  active: boolean
  /** A field in the panel is taking keys: letters and digits stop being shortcuts. */
  setTyping: (typing: boolean) => void
  /** Keys for the hint line while this panel is active; undefined restores the default. */
  setHint: (hint: string | undefined) => void
}

export const PanelContext = createContext<PanelApi>({ active: false, setTyping: () => {}, setHint: () => {} })

export function usePanel(): PanelApi {
  return useContext(PanelContext)
}
