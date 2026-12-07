import { Box, Text } from 'ink'
import { useEffect, useState } from 'react'
import { useLoad } from '../data'
import { formatUnits } from 'viem'
import type { ActivityRecord } from '@/types/activity'
import { sentTransactions } from '../../lib/transactions'
import { type LogEntry, logsOn, clearLogs, loadLogs } from '../../lib/logs'
import { chainList, chains } from '../../lib/chains'
import { executeSend, explorerUrl, type PreparedSend } from '../../lib/send'
import { type Pending, pendingTransactions } from '../../lib/pending'
import { prepareCancel, prepareSpeedUp } from '../../lib/replace'
import { type Passwords, ReviewSign } from '../components/ReviewSign'
import { Busy } from '../components/Spinner'
import { setLogs } from '../../lib/settings-store'
import { moveCursor, ScrollList } from '../components/ScrollList'
import { usePanel, useAppState } from '../state'
import { errorText, type Status, toneColor, track } from '../util'
import { sentText } from '../../lib/explain'
import { quoted } from '../../lib/message'
import { useKeys } from '../keys'

function amount(r: ActivityRecord): string {
  if (r.type === 'erc721') return `Token ID: ${r.nftId}`
  if (r.type === 'erc20') return `${formatUnits(BigInt(r.tokenValue ?? '0'), r.tokenDecimals ?? 18)} ${r.tokenSymbol ?? ''}`.trim()
  const chain = chainList.find((c) => c.id === r.chainId)
  return `${formatUnits(BigInt(r.nativeValue ?? '0'), 18)} ${chain?.nativeCurrency.symbol ?? 'ETH'}`
}

const time = new Intl.DateTimeFormat(undefined, { dateStyle: 'short', timeStyle: 'medium' })

const NO_PENDING: Pending[] = []
const NO_RECORDS: ActivityRecord[] = []
const NO_LOGS: LogEntry[] = []

const chainName = (id: number) => chainList.find((c) => c.id === id)?.name ?? `chain ${id}`

/** What the active wallet sent with ethnym, newest first, with explorer links: pending ones first, which it can speed up or cancel. */
export function OutgoingPanel() {
  const app = useAppState()
  const { active, setHint } = usePanel()
  const [cursor, setCursor] = useState(0)
  const [reviewing, setReviewing] = useState<PreparedSend | null>(null)
  const [busy, setBusy] = useState<string>()
  const [status, setStatus] = useState<Status>()
  const [reload, setReload] = useState(0)

  const address = app.active?.address
  const history = useLoad(
    `${address}:${app.offline}:${reload}`,
    async () => {
      if (!address) return undefined
      // Checking the pending ones first moves those mined since into the history.
      const pending = await pendingTransactions({ wallet: address, check: !app.offline }).catch((): Pending[] => [])
      return { pending, records: await sentTransactions(address) }
    },
    { skip: !address },
  ).data
  const pending = history?.pending ?? NO_PENDING
  const records = history?.records ?? NO_RECORDS

  // While something is pending, look again every 15 seconds.
  useEffect(() => {
    if (!pending.length || app.offline) return undefined
    const timer = setInterval(() => setReload((r) => r + 1), 15_000)
    return () => clearInterval(timer)
  }, [pending.length, app.offline])

  const count = pending.length + records.length
  const selectedPending = cursor < pending.length ? pending[cursor] : undefined
  useEffect(() => setHint(selectedPending && !reviewing ? 's speed up · c cancel' : undefined), [selectedPending, reviewing, setHint])

  const prepare = async (p: Pending, kind: 'speed-up' | 'cancel') => {
    setStatus(undefined)
    try {
      const input = { hash: p.latest.hash, chain: p.chain, wallet: app.active ?? undefined }
      setReviewing(await track(setBusy, kind === 'speed-up' ? 'Preparing the speed-up…' : 'Preparing the cancel…', () => (kind === 'speed-up' ? prepareSpeedUp(input) : prepareCancel(input))))
    } catch (e) {
      setStatus({ tone: 'error', text: errorText(e) })
      setReload((r) => r + 1)
    } finally {
      setBusy(undefined)
    }
  }

  useKeys(
    (input, key) => {
      const moved = moveCursor(input, key, cursor, count)
      if (moved !== undefined) {
        setStatus(undefined)
        return setCursor(moved)
      }
      if (selectedPending && !busy && (input === 's' || input === 'c')) void prepare(selectedPending, input === 's' ? 'speed-up' : 'cancel')
    },
    { isActive: active && !reviewing },
  )

  if (!app.active) return <Text dimColor>Select a wallet to see what it sent.</Text>
  if (reviewing) {
    const sign = async ({ password, stationPassword }: Passwords) => {
      // It's watched from the list: no need to wait here.
      const result = await executeSend(reviewing, { password }, { gasStationPassword: stationPassword, wait: false })
      setReviewing(null)
      setStatus({ tone: 'ok', text: `${sentText(reviewing, result)} It is waiting to be mined: the list below shows when it is.` })
      setReload((r) => r + 1)
    }
    return <ReviewSign prepared={reviewing} onSign={sign} onCancel={() => setReviewing(null)} />
  }
  const selected = cursor >= pending.length ? records[cursor - pending.length] : undefined
  return (
    <Box flexDirection="column" gap={1}>
      <ScrollList
        index={cursor}
        active={active}
        height={5}
        empty={<Text dimColor>Nothing sent from this wallet with ethnym yet.</Text>}
        items={[
          ...pending.map((p) => ({
            key: `pending:${p.chainId}:${p.sender}:${p.nonce}`,
            node: (
              <Box flexDirection="column">
                <Text>
                  <Text color="yellow">Pending</Text> <Text dimColor>· {chainName(p.chainId)} · nonce {p.nonce} · {time.format(p.sent[0]!.sentAt)}{p.sent.length > 1 ? ` · sent ${p.sent.length} times` : ''}{p.checked ? '' : ' · not checked'}</Text>
                </Text>
                <Text dimColor>{p.latest.text}</Text>
              </Box>
            ),
          })),
          ...records.map((r) => ({
            key: `${r.chainId}:${r.txHash}`,
            node: (
              <Box flexDirection="column">
                <Text>
                  {amount(r)} <Text dimColor>· {chainName(r.chainId)} · {time.format(r.timestamp)}</Text>
                </Text>
                <Text dimColor>To {r.ensName ? `${r.ensName} (${r.to})` : r.to}</Text>
              </Box>
            ),
          })),
        ]}
      />
      {selectedPending && <Text dimColor>{explorerUrl(selectedPending.chainId, selectedPending.latest.hash) ?? selectedPending.latest.hash}</Text>}
      {selectedPending && <Text dimColor>Taking too long? s sends it again with a higher fee; c cancels it.</Text>}
      {selected?.message && <Text wrap="wrap">Message: {quoted(selected.message)}</Text>}
      {selected && <Text dimColor>{explorerUrl(selected.chainId, selected.txHash) ?? selected.txHash}</Text>}
      {busy && <Busy message={busy} />}
      {status && <Text color={toneColor[status.tone]}>{status.text}</Text>}
    </Box>
  )
}

const VIA: Record<LogEntry['via'], string> = { cli: 'CLI', mcp: 'MCP', app: 'app', menu: 'menus', agent: 'agent' }

/** Where an entry's transaction is: the explorer link, or the bare hash. */
function entryLink(e: LogEntry): string | undefined {
  if (!e.txHash) return undefined
  const chainId = e.chain && e.chain in chains ? chains[e.chain as keyof typeof chains].id : undefined
  return (chainId !== undefined && explorerUrl(chainId, e.txHash)) || e.txHash
}

/**
 * The logs: what was done with ethnym on this device, newest first.
 * Off until turned on here (t), in Settings in the menus, or with
 * `ethnym settings logs on`.
 */
export function LogsPanel() {
  const { active, setHint } = usePanel()
  const [cursor, setCursor] = useState(0)
  const [confirming, setConfirming] = useState(false)
  const [status, setStatus] = useState<Status>()
  const [reload, setReload] = useState(0)
  // Read again when the panel becomes active, after a change here, and after any in the app.
  const logs = useLoad(`${reload}:${active}`, async () => {
    const [isOn, list] = await Promise.all([logsOn(), loadLogs({ limit: 500 })])
    return { on: isOn, entries: list }
  }).data
  const on = logs ? logs.on : null
  const entries = logs?.entries ?? NO_LOGS

  useEffect(() => setHint(on ? 't turn off · x clear' : 't turn on'), [on, setHint])

  useKeys(
    async (input, key) => {
      const moved = moveCursor(input, key, cursor, entries.length)
      if (moved !== undefined) {
        setConfirming(false)
        return setCursor(moved)
      }
      if (input === 't') {
        setConfirming(false)
        await setLogs(!on)
        setStatus({ tone: 'ok', text: on ? 'Logs are off. What was logged stays until you clear it.' : 'Logs are on: from now on, what you do with ethnym on this device is logged here.' })
        return setReload((r) => r + 1)
      }
      if (input === 'x' && entries.length) {
        if (!confirming) {
          setConfirming(true)
          return setStatus({ tone: 'info', text: `Delete all ${entries.length} entries? Press x again.` })
        }
        const deleted = await clearLogs()
        setConfirming(false)
        setCursor(0)
        setStatus({ tone: 'ok', text: `Deleted ${deleted === 1 ? '1 log entry' : `${deleted} log entries`}.` })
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
        <Text>Logs are off.</Text>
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
      {!on && <Text color="yellow">Logs are off: nothing new is logged. Press t to turn them back on.</Text>}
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
