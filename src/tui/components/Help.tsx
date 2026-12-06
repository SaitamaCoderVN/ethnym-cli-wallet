import { Box, Text } from 'ink'
import { pages } from '../pages'
import { Panel } from './Panel'

const keys: [string, string][] = [
  [`1-${pages.length}`, 'switch page'],
  ['tab', 'next panel (shift+tab: previous)'],
  ['↑↓  j k', 'move in a list'],
  ['enter', 'select, or start typing in a field'],
  ['esc', 'stop typing, cancel a form, or close this list'],
  ['s  c', 'on a pending send (Send, Outgoing): speed it up, or cancel it'],
  ['o', 'log out: deselect the wallet and close a session wallet'],
  ['?', 'show or hide this list'],
  ['q', 'quit (ctrl+c works too)'],
]

export function Help() {
  return (
    <Panel title="Keys" active>
      <Box flexDirection="column">
        {keys.map(([key, action]) => (
          <Box key={key}>
            <Box width={10}>
              <Text bold>{key}</Text>
            </Box>
            <Text>{action}</Text>
          </Box>
        ))}
      </Box>
      <Text dimColor>While you type in a field, letters and digits go into it. Tab and esc still work.</Text>
      <Text dimColor>In a shell, ethnym help lists every command, and ethnym help send shows one with its options.</Text>
    </Panel>
  )
}
