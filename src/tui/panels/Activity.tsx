import { Box, Text, useInput } from 'ink'
import { useEffect, useState } from 'react'
import { formatUnits } from 'viem'
import type { ActivityRecord } from '@/types/activity'
import { outgoingActivity } from '../../lib/activity'
import { chainList } from '../../lib/chains'
import { explorerUrl } from '../../lib/send'
import { moveCursor, ScrollList } from '../components/ScrollList'
import { usePanel, useAppState } from '../state'

function amount(r: ActivityRecord): string {
  if (r.type === 'erc721') return `Token ID: ${r.nftId}`
  if (r.type === 'erc20') return `${formatUnits(BigInt(r.tokenValue ?? '0'), r.tokenDecimals ?? 18)} ${r.tokenSymbol ?? ''}`.trim()
  const chain = chainList.find((c) => c.id === r.chainId)
  return `${formatUnits(BigInt(r.nativeValue ?? '0'), 18)} ${chain?.nativeCurrency.symbol ?? 'ETH'}`
}

const time = new Intl.DateTimeFormat(undefined, { dateStyle: 'short', timeStyle: 'medium' })

/** What the active wallet sent with ethnym, newest first, with explorer links. */
export function OutgoingPanel() {
  const app = useAppState()
  const { active } = usePanel()
  const [records, setRecords] = useState<ActivityRecord[]>([])
  const [cursor, setCursor] = useState(0)

  useEffect(() => {
    if (!app.active) return setRecords([])
    outgoingActivity(app.active.address).then(setRecords)
  }, [app.active, app.revision])

  useInput(
    (input, key) => {
      const moved = moveCursor(input, key, cursor, records.length)
      if (moved !== undefined) setCursor(moved)
    },
    { isActive: active },
  )

  if (!app.active) return <Text dimColor>Select a wallet to see what it sent.</Text>
  const selected = records[cursor]
  return (
    <Box flexDirection="column" gap={1}>
      <ScrollList
        index={cursor}
        active={active}
        height={5}
        empty={<Text dimColor>Nothing sent from this wallet with ethnym yet.</Text>}
        items={records.map((r) => ({
          key: `${r.chainId}:${r.txHash}`,
          node: (
            <Box flexDirection="column">
              <Text>
                {amount(r)} <Text dimColor>· {chainList.find((c) => c.id === r.chainId)?.name ?? `chain ${r.chainId}`} · {time.format(r.timestamp)}</Text>
              </Text>
              <Text dimColor>To {r.ensName ? `${r.ensName} (${r.to})` : r.to}</Text>
            </Box>
          ),
        }))}
      />
      {selected && <Text dimColor>{explorerUrl(selected.chainId, selected.txHash) ?? selected.txHash}</Text>}
    </Box>
  )
}
