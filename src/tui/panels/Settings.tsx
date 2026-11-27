import { Box, Text } from 'ink'
import { type ChainName, chainNames, defaultRpcUrl } from '../../lib/chains'
import { Menu } from '../components/Menu'

type NetworkProps = {
  chain: ChainName
  active: boolean
  onChange: (chain: ChainName) => void
}

export function NetworkPanel({ chain, active, onChange }: NetworkProps) {
  return (
    <Menu
      items={chainNames.map((name) => ({ label: name === chain ? `${name} (current)` : name, value: name }))}
      initialIndex={chainNames.indexOf(chain)}
      active={active}
      onSelect={onChange}
    />
  )
}

export function RpcPanel({ chain }: { chain: ChainName }) {
  return (
    <Box flexDirection="column" gap={1}>
      <Text>{defaultRpcUrl(chain)}</Text>
      <Text dimColor>Custom RPCs aren't in the UI yet. The balance command takes --rpc.</Text>
    </Box>
  )
}
