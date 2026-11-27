import { Box, Text } from 'ink'
import { useRef, useState } from 'react'
import type { Balance, getBalance } from '../../lib/balance'
import type { ChainName } from '../../lib/chains'
import { TextInput } from '../components/TextInput'

type State =
  | { status: 'idle' }
  | { status: 'loading' }
  | { status: 'done'; balance: Balance }
  | { status: 'error'; message: string }

type Props = {
  chain: ChainName
  lookup: typeof getBalance
}

export function BalanceScreen({ chain, lookup }: Props) {
  const [target, setTarget] = useState('')
  const [state, setState] = useState<State>({ status: 'idle' })
  // Ignore a slow earlier lookup that finishes after a newer one.
  const latest = useRef(0)

  async function submit() {
    if (!target.trim()) return
    const id = ++latest.current
    setState({ status: 'loading' })
    try {
      const balance = await lookup({ target, chain })
      if (id === latest.current) setState({ status: 'done', balance })
    } catch (error) {
      if (id === latest.current) setState({ status: 'error', message: error instanceof Error ? error.message : String(error) })
    }
  }

  return (
    <Box flexDirection="column" gap={1}>
      <Box>
        <Text>Address or ENS name: </Text>
        <TextInput value={target} onChange={setTarget} onSubmit={submit} placeholder="vitalik.eth" />
      </Box>
      {state.status === 'loading' && <Text dimColor>Looking up…</Text>}
      {state.status === 'error' && <Text color="red">{state.message}</Text>}
      {state.status === 'done' && (
        <Box flexDirection="column">
          {state.balance.ensName && <Text bold>{state.balance.ensName}</Text>}
          {/* Always the full address: truncated addresses invite address poisoning. */}
          <Text>{state.balance.address}</Text>
          <Text color="green">
            {state.balance.balance} {state.balance.symbol}
            <Text dimColor> on {state.balance.chain}</Text>
          </Text>
        </Box>
      )}
    </Box>
  )
}
