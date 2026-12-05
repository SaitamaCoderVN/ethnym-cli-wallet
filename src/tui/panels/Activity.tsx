import { Box, Text, useInput } from 'ink'
import { useEffect, useState } from 'react'
import { formatUnits } from 'viem'
import type { ActivityRecord } from '@/types/activity'
import { sentTransactions } from '../../lib/transactions'
import { type ActivityEntry, activityLogOn, clearActivityLog, loadActivityLog } from '../../lib/activity-log'
import { chainList, chains } from '../../lib/chains'
import { explorerUrl } from '../../lib/send'
import { setActivityLog } from '../../lib/settings-store'
import { moveCursor, ScrollList } from '../components/ScrollList'
import { usePanel, useAppState } from '../state'
import { type Status, toneColor } from '../util'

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
    sentTransactions(app.active.address).then(setRecords)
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

const VIA: Record<ActivityEntry['via'], string> = { cli: 'CLI', mcp: 'MCP', app: 'app', menu: 'menus', agent: 'agent' }

/** Where an entry's transaction is: the explorer link, or the bare hash. */
function entryLink(e: ActivityEntry): string | undefined {
  if (!e.txHash) return undefined
  const chainId = e.chain && e.chain in chains ? chains[e.chain as keyof typeof chains].id : undefined
  return (chainId !== undefined && explorerUrl(chainId, e.txHash as `0x${string}`)) || e.txHash
}

/**
 * The activity log: what was done with ethnym on this device, newest first.
 * Off until turned on here (t), in Settings in the menus, or with
 * `ethnym settings log on`.
 */
export function ActivityLogPanel() {
  const app = useAppState()
  const { active, setHint } = usePanel()
  const [on, setOn] = useState<boolean | null>(null)
  const [entries, setEntries] = useState<ActivityEntry[]>([])
  const [cursor, setCursor] = useState(0)
  const [confirming, setConfirming] = useState(false)
  const [status, setStatus] = useState<Status>()
  const [reload, setReload] = useState(0)

  useEffect(() => {
    let live = true
    Promise.all([activityLogOn(), loadActivityLog({ limit: 500 })]).then(([isOn, list]) => {
      if (!live) return
      setOn(isOn)
      setEntries(list)
    })
    return () => {
      live = false
    }
  }, [app.revision, reload, active])

  useEffect(() => setHint(on ? 't turn off · x clear' : 't turn on'), [on, setHint])

  useInput(
    async (input, key) => {
      const moved = moveCursor(input, key, cursor, entries.length)
      if (moved !== undefined) {
        setConfirming(false)
        return setCursor(moved)
      }
      if (input === 't') {
        setConfirming(false)
        await setActivityLog(!on)
        setStatus({ tone: 'ok', text: on ? 'The activity log is off. What it logged stays until you clear it.' : 'The activity log is on' })
        return setReload((r) => r + 1)
      }
      if (input === 'x' && entries.length) {
        if (!confirming) {
          setConfirming(true)
          return setStatus({ tone: 'info', text: `Delete all ${entries.length} entries? Press x again.` })
        }
        const count = await clearActivityLog()
        setConfirming(false)
        setCursor(0)
        setStatus({ tone: 'ok', text: `Deleted ${count} ${count === 1 ? 'entry' : 'entries'}` })
        setReload((r) => r + 1)
      }
    },
    { isActive: active },
  )

  const statusLine = status && <Text color={toneColor[status.tone]}>{status.text}</Text>
  if (on === null) return null
  if (!on && !entries.length) {
    return (
      <Box flexDirection="column" gap={1}>
        <Text>The activity log is off.</Text>
        <Text dimColor>
          When on, ethnym keeps a log of what you do with it on this device: wallets created, imported, deleted or revealed, sends, Safe approvals, backups,
          settings, unlocking. It stays on this device and holds no secrets. Hidden and Shamir wallets are never in it.
        </Text>
        <Text dimColor>Press t to turn it on.</Text>
        {statusLine}
      </Box>
    )
  }
  const selected = entries[cursor]
  const link = selected && entryLink(selected)
  return (
    <Box flexDirection="column" gap={1}>
      {!on && <Text color="yellow">The activity log is off: nothing new is logged. Press t to turn it back on.</Text>}
      <ScrollList
        index={cursor}
        active={active}
        height={5}
        empty={<Text dimColor>Nothing logged yet. What you do from now on shows here.</Text>}
        items={entries.map((e, i) => ({
          key: `${i}:${e.time}`,
          node: (
            <Box flexDirection="column">
              <Text>{e.text}</Text>
              <Text dimColor>
                {time.format(new Date(e.time))} · {VIA[e.via] ?? e.via}
                {e.chain ? ` · ${e.chain}` : ''}
              </Text>
            </Box>
          ),
        }))}
      />
      {link && <Text dimColor>{link}</Text>}
      {statusLine}
    </Box>
  )
}
