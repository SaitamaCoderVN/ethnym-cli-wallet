import { Box, Text, useApp, useInput, useWindowSize } from 'ink'
import { useRef, useState } from 'react'
import { getBalance } from '../lib/balance'
import { type ChainName, defaultRpcUrl } from '../lib/chains'
import { Help } from './components/Help'
import { Panel } from './components/Panel'
import { TabBar } from './components/TabBar'
import { fitsSideBySide, type PanelDef, pages } from './pages'
import { BalancesPanel } from './panels/Balances'
import { Placeholder } from './panels/Placeholder'
import { NetworkPanel, RpcPanel } from './panels/Settings'

export type AppProps = {
  /** Balance lookup. Tests pass a fake; the app uses the RPC. */
  lookup?: typeof getBalance
}

/**
 * Keys work at three levels: number keys pick a page, Tab picks a panel on it,
 * and the active panel handles everything else. While a text field is taking
 * keys ("typing"), letters and digits go into it and only Tab and Esc stay global.
 */
type Nav = {
  page: number
  panel: number
  /** A text field is taking keys. */
  typing: boolean
  help: boolean
}

export function App({ lookup = getBalance }: AppProps) {
  const { exit } = useApp()
  const { columns } = useWindowSize()
  const [chain, setChain] = useState<ChainName>('ethereum')
  const [nav, setNavState] = useState<Nav>({ page: 0, panel: 0, typing: false, help: false })
  // Several keys can arrive in one read, before React re-renders. The key handler
  // reads and writes this ref so each key sees what the previous one did.
  const navRef = useRef(nav)
  const setNav = (update: Partial<Nav>) => {
    navRef.current = { ...navRef.current, ...update }
    setNavState(navRef.current)
  }

  const { typing, help } = nav
  const page = pages[nav.page] ?? pages[0]
  const panel = page.panels[nav.panel] ?? page.panels[0]
  const sideBySide = fitsSideBySide(columns, page.panels.length)

  function goTo(pageIndex: number, panelIndex: number) {
    const target = (pages[pageIndex] ?? pages[0]).panels[panelIndex]
    // Entering a panel that opens on a field starts typing, like focusing an input on the web.
    setNav({ page: pageIndex, panel: panelIndex, typing: target?.field === true, help: false })
  }

  useInput((input, key) => {
    const current = navRef.current
    // Tab works everywhere, including while typing.
    if (key.tab) {
      const count = (pages[current.page] ?? pages[0]).panels.length
      return goTo(current.page, (current.panel + (key.shift ? -1 : 1) + count) % count)
    }
    // Letter and digit shortcuts only while no field is taking keys.
    if (current.typing) return
    if (key.escape) setNav({ help: false })
    else if (input === '?') setNav({ help: !current.help })
    else if (input === 'q') exit()
    else if (/^[1-9]$/.test(input) && Number(input) <= pages.length) goTo(Number(input) - 1, 0)
  })

  function body(def: PanelDef, active: boolean) {
    switch (def.id) {
      case 'balances':
        return (
          <BalancesPanel
            chain={chain}
            lookup={lookup}
            active={active}
            typing={active && typing}
            onTypingChange={(next) => setNav({ typing: next })}
          />
        )
      case 'network':
        return <NetworkPanel chain={chain} active={active} onChange={setChain} />
      case 'rpc':
        return <RpcPanel chain={chain} />
      default:
        return <Placeholder about={def.about} />
    }
  }

  return (
    <Box flexDirection="column" paddingX={1}>
      <Text>
        <Text bold color="cyan">
          ETHnym
        </Text>
        <Text dimColor>
          {'  '}
          {chain} · {new URL(defaultRpcUrl(chain)).host}
        </Text>
      </Text>
      <TabBar items={pages.map((p) => p.label)} active={nav.page} numbered />

      <Box flexDirection="column" marginTop={1}>
        {help && <Help />}
        {/* Hidden rather than unmounted while help is open, so typed text and results survive. */}
        <Box display={help ? 'none' : 'flex'} flexDirection="column">
          {!sideBySide && page.panels.length > 1 && (
            <TabBar items={page.panels.map((p) => p.title)} active={nav.panel} />
          )}
          <Box gap={1}>
            {page.panels.map((def, i) => (
              <Panel key={def.id} title={def.title} active={i === nav.panel} hidden={!sideBySide && i !== nav.panel}>
                {body(def, i === nav.panel && !help)}
              </Panel>
            ))}
          </Box>
        </Box>
      </Box>

      <Text dimColor>{hint({ help, typing, panel, panelCount: page.panels.length })}</Text>
    </Box>
  )
}

function hint({ help, typing, panel, panelCount }: { help: boolean; typing: boolean; panel: PanelDef; panelCount: number }) {
  if (help) return 'esc close'
  const tab = panelCount > 1 ? 'tab next panel' : undefined
  if (typing) return ['typing', panel.typingHint, 'esc stop typing', tab].filter(Boolean).join(' · ')
  return ['1-5 pages', tab, panel.hint, '? keys', 'q quit'].filter(Boolean).join(' · ')
}
