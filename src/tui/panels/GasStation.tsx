import { Box, Text } from 'ink'
import { useEffect, useState } from 'react'
import { useLoad } from '../data'
import { type Address, getAddress, isAddressEqual } from 'viem'
import { isPasskeyWallet, walletLabel } from '@/lib/wallet-meta'
import { gasStationAddress, setGasStation } from '../../lib/gas-station'
import { moveCursor, ScrollList } from '../components/ScrollList'
import { usePanel, useAppState } from '../state'
import { errorText, type Status, toneColor } from '../util'
import { useKeys } from '../keys'

/** The gas station: the saved wallet that pays the gas for delegated wallets. */
export function GasStationPanel() {
  const app = useAppState()
  const { active, setHint } = usePanel()
  const current = useLoad('', gasStationAddress).data ?? null
  const [cursor, setCursor] = useState(0)
  const [status, setStatus] = useState<Status>()
  const wallets = app.wallets.filter((w) => !isPasskeyWallet(w))
  const isCurrent = (address: string) => current !== null && isAddressEqual(current, address as Address)
  const saved = current ? wallets.find((w) => isCurrent(w.address)) : undefined

  useEffect(() => setHint(`↑↓ move · enter make it the gas station${current ? ' · x none' : ''}`), [setHint, current])

  const act = async (run: () => Promise<string>) => {
    try {
      setStatus({ tone: 'ok', text: await run() })
      app.refresh()
    } catch (e) {
      setStatus({ tone: 'error', text: errorText(e) })
    }
  }

  useKeys(
    (input, key) => {
      const moved = moveCursor(input, key, cursor, wallets.length)
      if (moved !== undefined) return setCursor(moved)
      const wallet = wallets[cursor]
      if (key.return && wallet) {
        return act(
          async () => (
            await setGasStation(wallet),
            `${walletLabel(wallet)} (${wallet.address}) is the gas station now: when a wallet delegated to Calibur or Ambire sends, you can pick it to send the transaction and pay the network fee. It needs ETH on each chain you use it on.`
          ),
        )
      }
      if (input === 'x' && current) return act(async () => (await setGasStation(null), 'Turned the gas station off: every wallet pays its own network fees.'))
    },
    { isActive: active },
  )

  return (
    <Box flexDirection="column" gap={1}>
      <Text dimColor>
        The gas station pays the gas for the other wallets. A wallet delegated to Calibur or Ambire signs, and the gas station sends it and pays: pick it when sending,
        or on the Delegation page (g).
      </Text>
      <Box flexDirection="column">
        <Text>Gas station: {current ? (saved ? walletLabel(saved) : <Text color="yellow">a wallet no longer saved here</Text>) : 'none'}</Text>
        {current && <Text>{getAddress(current)}</Text>}
      </Box>
      <ScrollList
        index={cursor}
        active={active}
        empty={<Text dimColor>No wallets yet.</Text>}
        items={wallets.map((w) => ({
          key: w.id,
          node: (
            <Box flexDirection="column">
              <Text>
                {walletLabel(w)}
                {isCurrent(w.address) ? <Text color="green"> (gas station)</Text> : null}
              </Text>
              <Text dimColor>{getAddress(w.address)}</Text>
            </Box>
          ),
        }))}
      />
      {status && <Text color={toneColor[status.tone]}>{status.text}</Text>}
    </Box>
  )
}
