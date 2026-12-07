import { Box, Text } from 'ink'
import { useEffect, useState } from 'react'
import { useLoad } from '../data'
import { withProgress } from '../../lib/progress'
import { isPasskeyWallet, walletLabel } from '@/lib/wallet-meta'
import type { Wallet } from '@/types/wallet'
import { copyToClipboard } from '../../lib/clipboard'
import {
  type ApprovalResult,
  approvalLines,
  approvalReviewLines,
  executeApproval,
  forgetProposal,
  listProposals,
  type PreparedApproval,
  type Proposal,
  prepareApproval,
  readProposal,
  rejectionFor,
  rememberProposal,
  STATUS_TEXT,
  type ShareLink,
  shareLinesShort,
  shareLink,
} from '../../lib/safe/proposals'
import { signsWithoutPassword } from '../../lib/signer'
import { Form, type FormValues } from '../components/Form'
import { moveCursor, ScrollList } from '../components/ScrollList'
import { Busy } from '../components/Spinner'
import { useAppState, usePanel } from '../state'
import { errorText, type Status, toneColor, track } from '../util'
import { andList, approvedText, ranText, walletNamer } from '../../lib/explain'
import { chains } from '../../lib/chains'
import { useKeys } from '../keys'

const HINT = 'enter open · p paste a link · c copy link · x forget'

type Mode =
  | { kind: 'list' }
  | { kind: 'paste' }
  | { kind: 'details'; proposal: Proposal; share: ShareLink | null }
  | { kind: 'review'; prepared: PreparedApproval; asks: Wallet[]; title: string; back: Mode }
  | { kind: 'done'; result: ApprovalResult; prepared: PreparedApproval }

/** Saved wallets plus the session wallet: the signers this device has. */
function deviceWallets(app: ReturnType<typeof useAppState>): Wallet[] {
  return [...app.wallets, ...(app.session && !app.wallets.some((w) => w.id === app.session!.id) ? [app.session] : [])]
}

/**
 * Safe transactions waiting for signers: the ones proposed or opened here, and
 * any link another signer sends. Approving happens on-chain, so the list is
 * read from the chain each time.
 */
export function SafeProposalsPanel() {
  const app = useAppState()
  const { active, setHint } = usePanel()
  const [mode, setMode] = useState<Mode>({ kind: 'list' })
  const [cursor, setCursor] = useState(0)
  const [confirming, setConfirming] = useState<string>()
  const [status, setStatus] = useState<Status>()
  const [actionBusy, setBusy] = useState<string>()
  const [error, setError] = useState<string>()
  const [reload, setReload] = useState(0)

  useEffect(() => setHint(mode.kind === 'list' ? HINT : undefined), [mode.kind, setHint])
  // Read from the chain only while the panel is in view, with what the read says it's doing.
  const [reading, setReading] = useState<{ at: string; message: string }>()
  const readingAt = `${reload}#${app.revision}`
  const proposals = useLoad(
    String(reload),
    () => {
      const at = readingAt
      return withProgress((message) => setReading({ at, message }), listProposals)
    },
    { skip: !active || mode.kind !== 'list', onError: (e) => setStatus({ tone: 'error', text: errorText(e) }) },
  )
  const listed = proposals.data ?? null
  const busy = actionBusy ?? (proposals.loading ? (reading?.at === readingAt ? reading.message : 'Reading proposals from the chain…') : undefined)

  const copy = async (share: ShareLink | null) => {
    if (!share) return setStatus({ tone: 'error', text: 'No link for this one yet' })
    setStatus((await copyToClipboard(share.command)) ? { tone: 'ok', text: 'Copied the command to the clipboard' } : { tone: 'error', text: "Couldn't reach the clipboard here" })
  }

  const prepare = async (proposal: Proposal, reject: boolean, back: Mode) => {
    setError(undefined)
    setStatus(undefined)
    try {
      await track(setBusy, reject ? 'Preparing the rejection…' : 'Working out the fees…', async () => {
        const target = reject ? await rejectionFor(proposal) : proposal
        const executor = app.active && !isPasskeyWallet(app.active) ? app.active : undefined
        const prepared = await prepareApproval({ proposal: target, wallets: deviceWallets(app), executor })
        const wallets = prepared.mode === 'approve' ? prepared.approvals.map((a) => a.wallet) : [...prepared.execution!.signers, prepared.execution!.executor]
        const asks: Wallet[] = []
        for (const w of new Set(wallets)) if (!(await signsWithoutPassword(w))) asks.push(w)
        setMode({ kind: 'review', prepared, asks, title: reject ? `Reject nonce ${proposal.tx.nonce}` : 'Review', back })
      })
    } catch (e) {
      setStatus({ tone: 'error', text: errorText(e) })
    } finally {
      setBusy(undefined)
    }
  }

  const items = (listed ?? []).filter((l) => l.proposal)

  useKeys(
    async (input, key) => {
      const moved = moveCursor(input, key, cursor, items.length)
      if (moved !== undefined) {
        setConfirming(undefined)
        return setCursor(moved)
      }
      if (input === 'p') {
        setStatus(undefined)
        return setMode({ kind: 'paste' })
      }
      const item = items[cursor]
      if (!item) return
      if (key.return) return setMode({ kind: 'details', proposal: item.proposal!, share: item.share })
      if (input === 'c') return copy(item.share)
      if (input === 'x') {
        if (confirming !== item.record.id) {
          setConfirming(item.record.id)
          return setStatus({ tone: 'info', text: 'Forget this proposal here? Approvals already made stay on-chain. Press x again.' })
        }
        await forgetProposal(item.record.id)
        setConfirming(undefined)
        setStatus({ tone: 'ok', text: 'Forgot it on this device. Approvals already made stay on-chain, and its link opens it again.' })
        setCursor((c) => Math.max(0, c - 1))
        setReload((r) => r + 1)
      }
    },
    { isActive: active && mode.kind === 'list' && !busy },
  )

  useKeys(
    async (input, key) => {
      if (mode.kind !== 'details') return
      const { proposal, share } = mode
      if (key.escape || input === 'b') return setMode({ kind: 'list' })
      if (input === 'c') return copy(share)
      if (proposal.status === 'done') return
      if (input === 'a') return prepare(proposal, false, mode)
      if (input === 'r') return prepare(proposal, true, mode)
    },
    { isActive: active && mode.kind === 'details' && !busy },
  )

  useKeys(
    async (input) => {
      if (mode.kind !== 'done') return
      if (input === 'c' && mode.result.mode === 'approve') return copy(mode.result.share)
      setStatus(undefined)
      setMode({ kind: 'list' })
    },
    { isActive: active && mode.kind === 'done' },
  )

  const statusLine = busy ? <Busy message={busy} /> : status && <Text color={toneColor[status.tone]}>{status.text}</Text>

  if (mode.kind === 'paste') {
    const open = async (v: FormValues) => {
      setError(undefined)
      try {
        const proposal = await track(setBusy, 'Reading the proposal from the chain…', () => readProposal(v.link ?? ''))
        await rememberProposal({ chain: proposal.chain, safe: proposal.safe, tx: proposal.tx, approvals: [proposal.source!.txHash] })
        setMode({ kind: 'details', proposal, share: shareLink(proposal.chain, proposal.source!.txHash) })
      } catch (e) {
        setError(errorText(e))
      } finally {
        setBusy(undefined)
      }
    }
    return (
      <Box flexDirection="column" gap={1}>
        <Text bold>Open a link from another signer</Text>
        <Form
          fields={[{ key: 'link', label: 'The link: base:0x…, an explorer link, or the transaction hash', kind: 'text' }]}
          onSubmit={open}
          onCancel={() => setMode({ kind: 'list' })}
          busy={busy}
          error={error}
          submitLabel="Open"
        />
      </Box>
    )
  }

  if (mode.kind === 'details') {
    const { proposal, share } = mode
    return (
      <Box flexDirection="column" gap={1}>
        <ProposalLines proposal={proposal} wallets={deviceWallets(app)} />
        {share && <Lines lines={shareLinesShort(share)} dim />}
        {statusLine}
        <Text dimColor>{proposal.status === 'done' ? 'c copy link · esc back' : `a ${proposal.status === 'ready' ? 'run it' : 'approve'} · r reject · c copy link · esc back`}</Text>
      </Box>
    )
  }

  if (mode.kind === 'review') {
    const { prepared, asks, title, back } = mode
    const go = async (v: FormValues) => {
      setError(undefined)
      try {
        const passwords = Object.fromEntries(asks.map((w) => [w.id, v[`pw:${w.id}`] ?? '']))
        const result = await track(setBusy, prepared.mode === 'approve' ? 'Approving on-chain…' : 'Signing…', () => executeApproval(prepared, { passwords }))
        setMode({ kind: 'done', result, prepared })
        app.refresh()
      } catch (e) {
        setError(errorText(e))
      } finally {
        setBusy(undefined)
      }
    }
    const label = prepared.mode === 'approve' ? 'Approve on-chain' : 'Sign and run'
    return (
      <Box flexDirection="column" gap={1}>
        <Box flexDirection="column">
          <Text bold>{title}</Text>
          <Lines lines={prepared.proposal.description} />
          <Lines lines={approvalReviewLines(prepared)} />
        </Box>
        <Form
          key="review"
          fields={
            asks.length
              ? asks.map((w) => ({ key: `pw:${w.id}`, label: `Password for ${walletLabel(w)}`, kind: 'secret' as const }))
              : [{ key: 'go', label: `${label}?`, kind: 'choice', options: [{ label: 'Yes', value: 'yes' }] }]
          }
          onSubmit={go}
          onCancel={() => setMode(back)}
          busy={busy}
          error={error}
          submitLabel={label}
        />
      </Box>
    )
  }

  if (mode.kind === 'done') {
    const { result, prepared } = mode
    const name = walletNamer(app.wallets)
    if (result.mode === 'approve') {
      const left = result.threshold - result.approvedBy.length
      return (
        <Box flexDirection="column" gap={1}>
          <Text color="green">
            {`${approvedText(result.approvals.map((a) => name(a.signer)))} It has ${result.approvedBy.length} of the ${result.threshold} approvals it needs.`}
          </Text>
          <Lines lines={left > 0 ? shareLinesShort(result.share) : ['It has every approval it needs: open it again to run it.']} />
          {statusLine}
          <Text dimColor>{left > 0 ? 'c copy the command · any other key to go back' : 'Any key to go back'}</Text>
        </Box>
      )
    }
    return (
      <Box flexDirection="column" gap={1}>
        <Box flexDirection="column">
          <Text color={result.status === 'reverted' ? 'red' : 'green'}>
            {`Ran transaction number ${prepared.proposal.tx.nonce} of the Safe ${result.safe} on ${chains[result.chain].name}, with the signatures of ${andList(result.signers.map(name))}. ${name(result.executor)} sent it and paid the fee.`}
          </Text>
          <Text>{ranText(result.status, result.hash, result.explorerUrl)}</Text>
        </Box>
        <Text dimColor>Any key to go back.</Text>
      </Box>
    )
  }

  return (
    <Box flexDirection="column" gap={1}>
      {listed === null && !busy ? (
        <Text dimColor>Open this panel to read proposals from the chain.</Text>
      ) : (
        <ScrollList
          index={cursor}
          active={active}
          height={4}
          empty={<Text dimColor>Nothing waiting. Press p to open a link another signer sent.</Text>}
          items={items.map((l) => ({
            key: l.record.id,
            node: (
              <Box flexDirection="column">
                <Text bold>
                  Nonce {l.record.tx.nonce} · {l.proposal!.approvedBy.length} of {l.proposal!.state.threshold}
                  <Text dimColor> · {STATUS_TEXT[l.proposal!.status]}</Text>
                </Text>
                <Text>{l.record.safe}</Text>
                <Text dimColor>
                  {l.record.chain} · {summary(l.proposal!)}
                </Text>
              </Box>
            ),
          }))}
        />
      )}
      {statusLine}
    </Box>
  )
}

/** The proposal's first line of substance: what it sends, or what it calls. */
function summary(proposal: Proposal): string {
  return proposal.description.find((l) => /^(Send|Token transfer|NFT transfer|Rejection|Contract call|Delegatecall|A batch)/.test(l)) ?? 'Safe transaction'
}

function ProposalLines({ proposal, wallets }: { proposal: Proposal; wallets: Wallet[] }) {
  return (
    <Box flexDirection="column">
      <Text bold>{STATUS_TEXT[proposal.status]}</Text>
      <Lines lines={proposal.description} />
      <Lines lines={approvalLines(proposal, wallets)} />
    </Box>
  )
}

function Lines({ lines, dim }: { lines: string[]; dim?: boolean }) {
  return (
    <Box flexDirection="column">
      {lines.map((line, i) => (
        <Text key={`${i}:${line}`} dimColor={dim} color={line.startsWith('Note:') || line.startsWith('WARNING') ? 'yellow' : undefined}>
          {line}
        </Text>
      ))}
    </Box>
  )
}
