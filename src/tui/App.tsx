import { Box, Text, useApp, useInput } from 'ink'
import { useState } from 'react'
import { getBalance } from '../lib/balance'
import { type ChainName, chainNames, defaultRpcUrl } from '../lib/chains'
import { Menu } from './components/Menu'
import { BalanceScreen } from './screens/Balance'

type Screen = 'home' | 'balance' | 'chain'

const hints: Record<Screen, string> = {
  home: '↑↓ move · enter select · q quit',
  balance: 'enter look up · esc back',
  chain: '↑↓ move · enter select · esc back',
}

export type AppProps = {
  /** Balance lookup. Tests pass a fake; the app uses the RPC. */
  lookup?: typeof getBalance
}

export function App({ lookup = getBalance }: AppProps) {
  const { exit } = useApp()
  const [screen, setScreen] = useState<Screen>('home')
  const [chain, setChain] = useState<ChainName>('ethereum')

  useInput((input, key) => {
    if (key.escape) {
      if (screen === 'home') exit()
      else setScreen('home')
    } else if (input === 'q' && screen === 'home') {
      exit()
    }
  })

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

      <Box flexDirection="column" marginY={1}>
        {screen === 'home' && (
          <Menu<Screen | 'quit'>
            items={[
              { label: 'Check balance', value: 'balance' },
              { label: `Switch chain (${chain})`, value: 'chain' },
              { label: 'Quit', value: 'quit' },
            ]}
            onSelect={(value) => (value === 'quit' ? exit() : setScreen(value))}
          />
        )}
        {screen === 'balance' && <BalanceScreen chain={chain} lookup={lookup} />}
        {screen === 'chain' && (
          <Menu
            items={chainNames.map((name) => ({ label: name, value: name }))}
            initialIndex={chainNames.indexOf(chain)}
            onSelect={(name) => {
              setChain(name)
              setScreen('home')
            }}
          />
        )}
      </Box>

      <Text dimColor>{hints[screen]}</Text>
    </Box>
  )
}
