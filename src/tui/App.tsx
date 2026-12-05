import { Box, Text, useApp, useInput, useWindowSize } from 'ink'
import { useMemo, useRef, useState } from 'react'
import { walletLabel } from '@/lib/wallet-meta'
import type { getBalance } from '../lib/balance'
import { defaultRpcUrl } from '../lib/chains'
import { Help } from './components/Help'
import { Logo } from './components/Logo'
import { Panel } from './components/Panel'
import { TabBar } from './components/TabBar'
import { fitsSideBySide, PANEL_IDS, type PanelDef, type PanelId, pages } from './pages'
import { LogsPanel, OutgoingPanel } from './panels/Activity'
import { DeviceBackupPanel, KeystorePanel } from './panels/BackupPanels'
import { BalancesPanel } from './panels/Balances'
import { ContactsPanel } from './panels/Contacts'
import { Placeholder } from './panels/Placeholder'
import { SafeSendPanel, SafesPanel } from './panels/Safe'
import { SafeProposalsPanel } from './panels/SafeProposals'
import { SendPanel } from './panels/Send'
import { NetworkPanel, RpcPanel, UnlockPanel } from './panels/Settings'
import { UpdatePanel } from './panels/Update'
import { DelegationPanel } from './panels/Delegation'
import { GasStationPanel } from './panels/GasStation'
import { availableUpdate } from '../lib/update'
import { WalletsPanel } from './panels/Wallets'
import { AppStateProvider, PanelContext, useAppState } from './state'

export type AppProps = {
  /** Balance lookup. Tests pass a fake; the app uses the RPC. */
  lookup?: typeof getBalance
}

export function App({ lookup }: AppProps) {
  return (
    <AppStateProvider lookup={lookup}>
      <Shell />
    </AppStateProvider>
  )
}

type Nav = { page: number; panel: number; help: boolean }

/**
 * Keys work at three levels: number keys pick a page, Tab picks a panel on it,
 * and the active panel handles everything else. While a panel has a field
 * taking keys ("typing"), letters and digits go into it and only Tab stays
 * global; esc stops typing.
 */
function Shell() {
  const { exit } = useApp()
  const app = useAppState()
  const { columns } = useWindowSize()
  const [nav, setNavState] = useState<Nav>({ page: 0, panel: 0, help: false })
  // Several keys can arrive in one read, before React re-renders. The key handler
  // reads and writes refs so each key sees what the previous one did.
  const navRef = useRef(nav)
  const setNav = (update: Partial<Nav>) => {
    navRef.current = { ...navRef.current, ...update }
    setNavState(navRef.current)
  }
  const [typingBy, setTypingBy] = useState<Partial<Record<PanelId, boolean>>>({})
  const typingRef = useRef(typingBy)
  const [hints, setHints] = useState<Partial<Record<PanelId, string>>>({})

  // Stable per panel, so panels can use them in effects.
  const apis = useMemo(
    () =>
      Object.fromEntries(
        PANEL_IDS.map((id) => [
          id,
          {
            setTyping: (typing: boolean) => {
              if (Boolean(typingRef.current[id]) === typing) return
              typingRef.current = { ...typingRef.current, [id]: typing }
              setTypingBy(typingRef.current)
            },
            setHint: (hint: string | undefined) => setHints((h) => (h[id] === hint ? h : { ...h, [id]: hint })),
          },
        ]),
      ) as Record<PanelId, { setTyping: (typing: boolean) => void; setHint: (hint: string | undefined) => void }>,
    [],
  )

  const page = pages[nav.page] ?? pages[0]
  const panel = page.panels[nav.panel] ?? page.panels[0]
  const typing = Boolean(typingBy[panel.id]) && !nav.help
  const sideBySide = fitsSideBySide(columns, page.panels.length)

  useInput((input, key) => {
    const current = navRef.current
    const currentPage = pages[current.page] ?? pages[0]
    // Tab works everywhere, including while typing.
    if (key.tab) {
      const count = currentPage.panels.length
      return setNav({ panel: (current.panel + (key.shift ? -1 : 1) + count) % count, help: false })
    }
    const currentPanel = currentPage.panels[current.panel] ?? currentPage.panels[0]
    if (typingRef.current[currentPanel.id] && !current.help) return
    if (key.escape) setNav({ help: false })
    else if (input === '?') setNav({ help: !current.help })
    else if (input === 'q') exit()
    else if (input === 'o') app.select(null)
    else if (/^[1-9]$/.test(input) && Number(input) <= pages.length) setNav({ page: Number(input) - 1, panel: 0, help: false })
  })

  function body(def: PanelDef) {
    switch (def.id) {
      case 'wallets':
        return <WalletsPanel />
      case 'send':
        return <SendPanel />
      case 'balances':
        return <BalancesPanel />
      case 'address-book':
        return <ContactsPanel />
      case 'outgoing':
        return <OutgoingPanel />
      case 'logs':
        return <LogsPanel />
      case 'keystore':
        return <KeystorePanel />
      case 'device-backup':
        return <DeviceBackupPanel />
      case 'network':
        return <NetworkPanel />
      case 'rpc':
        return <RpcPanel />
      case 'unlock':
        return <UnlockPanel />
      case 'update':
        return <UpdatePanel />
      case 'safes':
        return <SafesPanel />
      case 'safe-send':
        return <SafeSendPanel />
      case 'delegation':
        return <DelegationPanel />
      case 'gas-station':
        return <GasStationPanel />
      case 'safe-pending':
        return <SafeProposalsPanel />
      default:
        return <Placeholder about={def.about} />
    }
  }

  const wallet = app.active
  // What the daily check (or a check anywhere) found; read when the app's data reloads.
  const update = useMemo(() => availableUpdate(), [app.revision])
  return (
    <Box flexDirection="column" paddingX={1}>
      <Text>
        <Logo />
        <Text dimColor>
          {'  '}
          {app.chain} · {new URL(defaultRpcUrl(app.chain)).host}
        </Text>
        {wallet ? <Text color={app.session ? 'magenta' : undefined}>{'  '}{walletLabel(wallet)}</Text> : <Text dimColor>{'  '}no wallet selected</Text>}
        {app.offline ? <Text color="yellow">{'  '}offline</Text> : null}
        {update ? <Text color="cyan">{'  '}ethnym {update} is out (Settings › Update)</Text> : null}
      </Text>
      <TabBar items={pages.map((p) => p.label)} active={nav.page} numbered />

      <Box flexDirection="column" marginTop={1}>
        {nav.help && <Help />}
        {/* Hidden rather than unmounted while help is open, so typed text and results survive. */}
        <Box display={nav.help ? 'none' : 'flex'} flexDirection="column">
          {!sideBySide && page.panels.length > 1 && <TabBar items={page.panels.map((p) => p.title)} active={nav.panel} />}
          <Box gap={1}>
            {page.panels.map((def, i) => (
              <Panel key={def.id} title={def.title} active={i === nav.panel} hidden={!sideBySide && i !== nav.panel}>
                <PanelContext.Provider value={{ active: i === nav.panel && !nav.help, ...apis[def.id] }}>{body(def)}</PanelContext.Provider>
              </Panel>
            ))}
          </Box>
        </Box>
      </Box>

      <Text dimColor>{hint({ help: nav.help, typing, panelHint: hints[panel.id], panelCount: page.panels.length })}</Text>
    </Box>
  )
}

function hint({ help, typing, panelHint, panelCount }: { help: boolean; typing: boolean; panelHint: string | undefined; panelCount: number }) {
  if (help) return 'esc close'
  const tab = panelCount > 1 ? 'tab next panel' : undefined
  if (typing) return ['typing', 'esc stop', tab].filter(Boolean).join(' · ')
  return [panelHint, `1-${pages.length} pages`, tab, 'o log out', '? keys', 'q quit'].filter(Boolean).join(' · ')
}
