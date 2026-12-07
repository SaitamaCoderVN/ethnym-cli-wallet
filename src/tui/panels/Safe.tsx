import { Box, Text } from 'ink'
import { useEffect, useState } from 'react'
import { useLoad, useStateFor } from '../data'
import { formatUnits } from 'viem'
import { isPasskeyWallet, walletLabel } from '@/lib/wallet-meta'
import type { SafeRecord } from '@/types/safe'
import type { Wallet } from '@/types/wallet'
import { findToken } from '../../lib/assets'
import { type ChainName, chainNames, chains } from '../../lib/chains'
import { WalletError } from '../../lib/errors'
import { connect, rpc } from '../../lib/network'
import {
  createSafe,
  deploySavedSafe,
  importSafe,
  type PreparedDeployment,
  planSafe,
  planSummary,
  prepareSafeDeployment,
  type SafePlan,
  safeOnNetwork,
  thresholdLabel,
  thresholdWarnings,
} from '../../lib/safe/create'
import { copyToClipboard } from '../../lib/clipboard'
import { shareLinesShort } from '../../lib/safe/proposals'
import { executeSafeSend, type PreparedSafeSend, prepareSafeSend, type SafeSendResult, safeSendReviewLines } from '../../lib/safe/safe-send'
import { loadSafes, removeSafe } from '../../lib/safe/safes'
import type { Asset } from '../../lib/send'
import { signsWithoutPassword } from '../../lib/signer'
import { Form, type FormValues } from '../components/Form'
import { moveCursor, ScrollList } from '../components/ScrollList'
import { Busy } from '../components/Spinner'
import { useAppState, usePanel } from '../state'
import { errorText, type Status, toneColor, track } from '../util'
import { WHILE_WAITING } from '../components/OutcomeText'
import { andList, approvedText, outcome, ranText, walletNamer } from '../../lib/explain'
import { PUBLIC_MESSAGE } from '../../lib/message'
import { useKeys } from '../keys'

const HINT = 'enter details · n new · i add existing · d deploy · x forget'

function parseChains(text: string | undefined): ChainName[] {
  const names = (text ?? '')
    .split(/[\s,]+/)
    .map((c) => c.trim().toLowerCase())
    .filter(Boolean)
  const unknown = names.filter((n) => !(chainNames as string[]).includes(n))
  if (unknown.length) throw new WalletError('INVALID_INPUT', `Unknown network: ${unknown.join(', ')}. Networks: ${chainNames.join(', ')}`)
  if (!names.length) throw new WalletError('INVALID_INPUT', 'Pick at least one network')
  return [...new Set(names)] as ChainName[]
}

const NO_SAFES: SafeRecord[] = []

/** The saved Safes, read again after every change. */
function useSafes(): SafeRecord[] {
  return useLoad('', loadSafes).data ?? NO_SAFES
}

/** Saved wallets plus the session wallet: the signers this device has. */
function deviceWallets(app: ReturnType<typeof useAppState>): Wallet[] {
  return [...app.wallets, ...(app.session && !app.wallets.some((w) => w.id === app.session!.id) ? [app.session] : [])]
}

function networksLine(safe: SafeRecord): string {
  const entries = Object.entries(safe.networks)
  if (!entries.length) return 'no networks yet'
  return entries.map(([c, n]) => `${chains[c as ChainName]?.name ?? c}: ${n.status === 'deployed' ? 'deployed' : 'not deployed yet'}`).join(' · ')
}

type Mode =
  | { kind: 'list' }
  | { kind: 'details'; safe: SafeRecord; lines: string[] | null }
  | { kind: 'create' }
  | { kind: 'create-review'; plan: SafePlan; name: string }
  | { kind: 'import' }
  | { kind: 'deploy'; safe: SafeRecord; prepared: PreparedDeployment; payer: Wallet; asks: boolean }

/** The Safes saved here: their networks, and creating, adding, deploying and forgetting them. */
export function SafesPanel() {
  const app = useAppState()
  const { active, setHint } = usePanel()
  const safes = useSafes()
  const [mode, setMode] = useState<Mode>({ kind: 'list' })
  const [cursor, setCursor] = useState(0)
  const [confirming, setConfirming] = useState<string>()
  const [status, setStatus] = useState<Status>()
  const [busy, setBusy] = useState<string>()
  const [error, setError] = useState<string>()

  useEffect(() => setHint(mode.kind === 'list' ? HINT : undefined), [mode.kind, setHint])
  const back = () => {
    setError(undefined)
    setMode({ kind: 'list' })
  }

  const attempt = async (first: string, fn: () => Promise<void>) => {
    setError(undefined)
    try {
      await track(setBusy, first, fn)
    } catch (e) {
      setError(errorText(e))
    } finally {
      setBusy(undefined)
    }
  }

  useKeys(
    async (input, key) => {
      const moved = moveCursor(input, key, cursor, safes.length)
      if (moved !== undefined) {
        setConfirming(undefined)
        return setCursor(moved)
      }
      if (input === 'n') return setMode({ kind: 'create' })
      if (input === 'i') return setMode({ kind: 'import' })
      const safe = safes[cursor]
      if (!safe) return
      if (key.return) {
        setMode({ kind: 'details', safe, lines: null })
        setStatus(undefined)
        try {
          const lines = await track(setBusy, `Reading ${safe.name} on ${app.chain}…`, () => details(safe, app.chain, deviceWallets(app)))
          setMode({ kind: 'details', safe, lines })
        } catch (e) {
          setMode({ kind: 'list' })
          setStatus({ tone: 'error', text: errorText(e) })
        } finally {
          setBusy(undefined)
        }
        return
      }
      if (input === 'd') {
        const payer = app.active
        if (!payer || isPasskeyWallet(payer)) return setStatus({ tone: 'error', text: 'Select a wallet that can sign to pay for the deployment' })
        setStatus(undefined)
        try {
          const prepared = await track(setBusy, `Preparing to deploy ${safe.name} on ${app.chain}…`, () => prepareSafeDeployment({ safe, chain: app.chain, payer }))
          if (!prepared.send) {
            await deploySavedSafe(safe, prepared)
            setStatus({ tone: 'ok', text: `${safe.name} is already deployed on ${chains[app.chain].name}` })
            app.refresh()
          } else setMode({ kind: 'deploy', safe, prepared, payer, asks: !(await signsWithoutPassword(payer)) })
        } catch (e) {
          setStatus({ tone: 'error', text: errorText(e) })
        } finally {
          setBusy(undefined)
        }
        return
      }
      if (input === 'x') {
        if (confirming !== safe.id) {
          setConfirming(safe.id)
          const reserved = Object.values(safe.networks).some((n) => n.status === 'counterfactual')
          return setStatus({
            tone: 'info',
            text: `Forget ${safe.name}? Nothing changes on-chain.${reserved && safe.setup ? ` It isn't deployed everywhere yet: note its signers (in order), threshold and salt nonce ${safe.setup.saltNonce} first.` : ''} Press x again.`,
          })
        }
        await removeSafe(safe.id)
        setConfirming(undefined)
        setStatus({ tone: 'ok', text: `Forgot the Safe ${safe.name} on this device. Nothing changed on-chain: add it again by its address, ${safe.address}, to use it here.` })
        setCursor((c) => Math.max(0, c - 1))
        app.refresh()
      }
    },
    { isActive: active && mode.kind === 'list' && !busy },
  )

  useKeys(() => setMode({ kind: 'list' }), { isActive: active && mode.kind === 'details' && !busy })

  if (mode.kind === 'details') {
    return (
      <Box flexDirection="column" gap={1}>
        <Box flexDirection="column">
          <Text bold>{mode.safe.name}</Text>
          <Text>{mode.safe.address}</Text>
        </Box>
        {mode.lines ? (
          <Box flexDirection="column">
            {mode.lines.map((line, i) => (
              <Text key={`${i}:${line}`}>{line}</Text>
            ))}
          </Box>
        ) : (
          <Busy message={busy ?? 'Reading…'} />
        )}
        {mode.lines && <Text dimColor>Any key to go back. Other networks: change the chain in Settings.</Text>}
      </Box>
    )
  }

  if (mode.kind === 'create') {
    return (
      <Box flexDirection="column" gap={1}>
        <Text bold>New Safe account</Text>
        <Form
          fields={[
            { key: 'name', label: 'Name', kind: 'text', placeholder: 'Treasury' },
            { key: 'owners', label: 'Signers: addresses, ENS names, wallets or contacts, comma-separated', kind: 'text' },
            { key: 'threshold', label: 'How many must sign each transaction', kind: 'text', placeholder: '2' },
            { key: 'chains', label: `Networks, comma-separated (${chainNames.join(', ')})`, kind: 'text' },
            { key: 'salt', label: 'Salt nonce (blank: the first free address)', kind: 'text', optional: true },
          ]}
          initial={{ chains: app.chain }}
          onSubmit={(v) =>
            attempt('Working out its address…', async () => {
              const threshold = (v.threshold ?? '').trim()
              const salt = (v.salt ?? '').trim()
              if (!/^\d+$/.test(threshold)) throw new WalletError('INVALID_INPUT', 'The threshold must be a whole number')
              if (salt && !/^\d+$/.test(salt)) throw new WalletError('INVALID_INPUT', 'The salt nonce must be a whole number')
              const plan = await planSafe({
                owners: (v.owners ?? '').split(','),
                threshold: Number(threshold),
                chains: parseChains(v.chains),
                saltNonce: salt ? BigInt(salt) : undefined,
              })
              setMode({ kind: 'create-review', plan, name: (v.name ?? '').trim() })
            })
          }
          onCancel={back}
          busy={busy}
          error={error}
          submitLabel="Review"
        />
      </Box>
    )
  }

  if (mode.kind === 'create-review') {
    const { plan, name } = mode
    return (
      <Box flexDirection="column" gap={1}>
        <Box flexDirection="column">
          {planSummary(plan, name).map((line, i) => (
            <Text key={`${i}:${line}`}>{line}</Text>
          ))}
          {thresholdWarnings(plan.threshold, plan.owners.length).map((w) => (
            <Text key={w} color="yellow">
              Note: {w}
            </Text>
          ))}
          <Text dimColor>It deploys on a network with its first transaction there, or press d on it in the list.</Text>
        </Box>
        <Form
          key="create-review"
          fields={[{ key: 'go', label: 'Create it?', kind: 'choice', options: [{ label: 'Yes', value: 'yes' }] }]}
          onSubmit={() =>
            attempt('Saving…', async () => {
              const safe = await createSafe(plan, name)
              setStatus({ tone: 'ok', text: `Created ${safe.name}. Press d to deploy it now, or it deploys with its first transaction.` })
              setMode({ kind: 'list' })
              app.refresh()
            })
          }
          onCancel={() => setMode({ kind: 'create' })}
          busy={busy}
          error={error}
          submitLabel="Create"
        />
      </Box>
    )
  }

  if (mode.kind === 'import') {
    return (
      <Box flexDirection="column" gap={1}>
        <Text bold>Add an existing Safe</Text>
        <Form
          fields={[
            { key: 'address', label: 'Safe address', kind: 'text' },
            { key: 'name', label: 'Name', kind: 'text' },
            { key: 'chains', label: 'Networks to look on, comma-separated', kind: 'text' },
          ]}
          initial={{ chains: chainNames.join(', ') }}
          onSubmit={(v) =>
            attempt('Looking for the Safe…', async () => {
              const { safe } = await importSafe({ address: v.address ?? '', name: v.name ?? '', chains: parseChains(v.chains) })
              setStatus({ tone: 'ok', text: `Added the Safe ${safe.name} (${safe.address}): ${networksLine(safe)}. Added by address, ethnym can use it only where it is deployed.` })
              setMode({ kind: 'list' })
              app.refresh()
            })
          }
          onCancel={back}
          busy={busy}
          error={error}
          submitLabel="Add"
        />
      </Box>
    )
  }

  if (mode.kind === 'deploy') {
    const { safe, prepared, payer, asks } = mode
    return (
      <Box flexDirection="column" gap={1}>
        <Box flexDirection="column">
          <Text bold>
            Deploy {safe.name} on {chains[prepared.chain].name}
          </Text>
          <Text>Address: {safe.address}</Text>
          <Text>Paid by: {walletLabel(payer)}</Text>
          <Text>         {payer.address}</Text>
          {prepared.send?.description.map((line, i) => (
            <Text key={`${i}:${line}`}>{line}</Text>
          ))}
        </Box>
        <Form
          key="deploy"
          fields={
            asks
              ? [{ key: 'password', label: `Password for ${walletLabel(payer)}`, kind: 'secret' }]
              : [{ key: 'go', label: 'Sign and send?', kind: 'choice', options: [{ label: 'Yes', value: 'yes' }] }]
          }
          onSubmit={(v) =>
            attempt('Deploying…', async () => {
              const { result } = await deploySavedSafe(safe, prepared, { password: asks ? v.password : undefined })
              const did = `Deployed the Safe ${safe.name} on ${chains[prepared.chain].name}, at ${safe.address}; ${walletLabel(payer)} paid for it.`
              setStatus({ tone: 'ok', text: result ? `${did}\n${outcome(result, WHILE_WAITING)}` : did })
              setMode({ kind: 'list' })
              app.refresh()
            })
          }
          onCancel={back}
          busy={busy}
          error={error}
          submitLabel="Sign and send"
        />
      </Box>
    )
  }

  return (
    <Box flexDirection="column" gap={1}>
      <ScrollList
        index={cursor}
        active={active}
        height={5}
        empty={<Text dimColor>No Safe accounts yet. Press n to create one, or i to add an existing one.</Text>}
        items={safes.map((s) => ({
          key: s.id,
          node: (
            <Box flexDirection="column">
              <Text bold>
                {s.name}
                <Text dimColor>
                  {' '}
                  · {s.setup ? thresholdLabel(s.setup.threshold, s.setup.owners.length) : 'added by address'}
                </Text>
              </Text>
              <Text>{s.address}</Text>
              <Text dimColor>{networksLine(s)}</Text>
            </Box>
          ),
        }))}
      />
      {busy ? <Busy message={busy} /> : status && <Text color={toneColor[status.tone]}>{status.text}</Text>}
    </Box>
  )
}

/** A Safe on one network, in lines: deployment, balance, signers (marking the ones on this device), nonce, warnings. */
async function details(safe: SafeRecord, chain: ChainName, wallets: Wallet[]): Promise<string[]> {
  const network = await connect(chain)
  const state = await safeOnNetwork(safe, network)
  const balance = await rpc(() => network.client.getBalance({ address: safe.address as `0x${string}` }))
  const here = (owner: string) => wallets.find((w) => w.address.toLowerCase() === owner.toLowerCase())
  return [
    `${chains[chain].name}: ${state.deployed ? `deployed, v${state.version}` : 'not deployed yet (it deploys with its first transaction)'}`,
    `Balance: ${formatUnits(balance, 18)} ${chains[chain].nativeCurrency.symbol}`,
    `${thresholdLabel(state.threshold, state.owners.length)} · nonce ${state.nonce}`,
    ...state.owners.map((o) => {
      const w = here(o)
      return `  ${o}${w ? `  ${walletLabel(w)}` : ''}`
    }),
    ...state.warnings.map((w) => `Note: ${w}`),
  ]
}

type SendStep =
  | { kind: 'form'; values: FormValues }
  | { kind: 'review'; prepared: PreparedSafeSend; asks: Wallet[]; values: FormValues }
  | { kind: 'done'; result: SafeSendResult; prepared: PreparedSafeSend }

const toSafeForm = (s: SendStep): SendStep => (s.kind === 'form' ? s : { kind: 'form', values: s.kind === 'review' ? s.values : { what: 'native' } })

/** Sending from a Safe: with enough signers here it runs; with fewer, it's proposed, and the signers here approve on-chain. */
export function SafeSendPanel() {
  const app = useAppState()
  const { active } = usePanel()
  const safes = useSafes()
  // What a send belongs to: a new wallet or chain goes back to the form, with what was typed.
  const key = `${app.active?.id}:${app.chain}`
  const [step, setStep] = useStateFor<SendStep>(key, toSafeForm, { kind: 'form', values: { what: 'native' } })
  const [busy, setBusy] = useState<string>()
  const [error, setError] = useStateFor<string | undefined>(key, () => undefined, undefined)

  const [copied, setCopied] = useState<string>()
  useKeys(
    async (input) => {
      if (step.kind === 'done' && step.result.mode === 'proposed' && input === 'c') {
        return setCopied((await copyToClipboard(step.result.share.command)) ? 'Copied the command to the clipboard' : "Couldn't reach the clipboard here")
      }
      setCopied(undefined)
      setStep({ kind: 'form', values: { what: 'native' } })
    },
    { isActive: active && step.kind === 'done' },
  )

  if (!safes.length) return <Text dimColor>No Safe accounts yet. Create or add one in the panel beside this one.</Text>
  const symbol = chains[app.chain].nativeCurrency.symbol

  if (step.kind === 'done') {
    const { result, prepared } = step
    const name = walletNamer(app.wallets)
    const where = chains[prepared.chain].name
    if (result.mode === 'proposed') {
      const approvers = result.approvals.map((a) => name(a.signer))
      return (
        <Box flexDirection="column" gap={1}>
          <Text color="green">
            {`Proposed it from the Safe ${prepared.safe.name} on ${where}.${approvers.length ? ` ${approvedText(approvers)}` : ''} It has ${result.approvedBy.length} of the ${result.threshold} approvals it needs.`}
          </Text>
          {result.deployed && <Text>The Safe is now deployed on {chains[app.chain].name}.</Text>}
          <Box flexDirection="column">
            {shareLinesShort(result.share).map((line, i) => (
              <Text key={`${i}:${line}`}>{line}</Text>
            ))}
          </Box>
          {copied && <Text color="cyan">{copied}</Text>}
          <Text dimColor>c copy the command · any other key for a new send. It's under Pending too.</Text>
        </Box>
      )
    }
    return (
      <Box flexDirection="column" gap={1}>
        <Box flexDirection="column">
          <Text color={result.status === 'reverted' ? 'red' : 'green'}>
            {`Sent from the Safe ${prepared.safe.name} on ${where}, signed by ${andList(result.signers.map(name))}. ${name(result.executor)} sent it and paid the fee.${result.deployed ? ` It deployed the Safe on ${where} too.` : ''}`}
          </Text>
          <Text>{ranText(result.status, result.hash, result.explorerUrl)}</Text>
        </Box>
        <Text dimColor>Any key for a new send.</Text>
      </Box>
    )
  }

  if (step.kind === 'review') {
    const { prepared, asks } = step
    const known = prepared.recipient.ensName ?? prepared.recipient.walletLabel
    const send = async (v: FormValues) => {
      setError(undefined)
      try {
        const passwords = Object.fromEntries(asks.map((w) => [w.id, v[`pw:${w.id}`] ?? '']))
        const result = await track(setBusy, prepared.mode === 'execute' ? 'Signing…' : 'Approving on-chain…', () => executeSafeSend(prepared, { passwords }))
        setStep({ kind: 'done', result, prepared })
        app.refresh()
      } catch (e) {
        setError(errorText(e))
      } finally {
        setBusy(undefined)
      }
    }
    return (
      <Box flexDirection="column" gap={1}>
        <Box flexDirection="column">
          <Text bold>Review</Text>
          <Text>From the Safe {prepared.safe.name}</Text>
          {prepared.description.map((line, i) => (
            <Text key={`${i}:${line}`} color={line.startsWith('Note:') ? 'yellow' : undefined}>
              {line}
            </Text>
          ))}
          {known && <Text dimColor>({known} is {prepared.recipient.address})</Text>}
          {prepared.message && <Text color="yellow">{PUBLIC_MESSAGE}</Text>}
          {safeSendReviewLines(prepared).map((line, i) => (
            <Text key={`r${i}:${line}`} color={line.startsWith('This also deploys') || line.startsWith('First,') ? 'yellow' : undefined}>
              {line}
            </Text>
          ))}
        </Box>
        <Form
          key="review"
          fields={
            asks.length
              ? asks.map((w) => ({ key: `pw:${w.id}`, label: `Password for ${walletLabel(w)}`, kind: 'secret' as const }))
              : [{ key: 'go', label: prepared.mode === 'execute' ? 'Sign and send?' : 'Approve it on-chain?', kind: 'choice', options: [{ label: 'Yes', value: 'yes' }] }]
          }
          onSubmit={send}
          onCancel={() => setStep({ kind: 'form', values: step.values })}
          busy={busy}
          error={error}
          submitLabel={prepared.mode === 'execute' ? 'Sign and send' : 'Approve on-chain'}
        />
      </Box>
    )
  }

  const fields = (v: FormValues) => {
    const what = v.what ?? 'native'
    return [
      { key: 'safe', label: 'From the Safe', kind: 'choice' as const, options: safes.map((s) => ({ label: s.name, value: s.id })) },
      {
        key: 'what',
        label: 'Send',
        kind: 'choice' as const,
        options: [
          { label: symbol, value: 'native' },
          { label: 'Token', value: 'erc20' },
          { label: 'NFT', value: 'erc721' },
        ],
      },
      ...(what === 'erc20' ? [{ key: 'token', label: 'Token (symbol or contract address)', kind: 'text' as const, placeholder: 'USDC' }] : []),
      ...(what === 'erc721'
        ? [
            { key: 'collection', label: 'Collection (contract address)', kind: 'text' as const },
            { key: 'tokenId', label: 'Token id', kind: 'text' as const },
          ]
        : []),
      { key: 'to', label: 'To (address, ENS name, wallet or contact)', kind: 'text' as const },
      ...(what === 'erc721' ? [] : [{ key: 'amount', label: 'Amount (or max)', kind: 'text' as const }]),
      ...(what === 'native' ? [{ key: 'message', label: 'Message (public on-chain, for good)', kind: 'text' as const, optional: true }] : []),
    ]
  }

  const review = async (v: FormValues) => {
    setError(undefined)
    try {
      await track(setBusy, 'Checking the send…', async () => {
        const safe = safes.find((s) => s.id === v.safe) ?? safes[0]!
        const tokenId = (v.tokenId ?? '').trim()
        if (v.what === 'erc721' && !/^\d+$/.test(tokenId)) throw new WalletError('INVALID_INPUT', 'The token id must be a whole number')
        const asset: Asset =
          v.what === 'erc20'
            ? { kind: 'erc20', token: await findToken(app.chain, v.token ?? '') }
            : v.what === 'erc721'
              ? { kind: 'erc721', contract: (v.collection ?? '').trim() as `0x${string}`, tokenId: BigInt(tokenId) }
              : { kind: 'native' }
        const executor = app.active && !isPasskeyWallet(app.active) ? app.active : undefined
        const prepared = await prepareSafeSend({ safe, chain: app.chain, to: v.to ?? '', asset, amount: v.amount, message: asset.kind === 'native' ? v.message : undefined, wallets: deviceWallets(app), executor })
        const asks: Wallet[] = []
        for (const w of new Set([...prepared.signers, prepared.executor])) if (!(await signsWithoutPassword(w))) asks.push(w)
        setStep({ kind: 'review', prepared, asks, values: v })
      })
    } catch (e) {
      setError(errorText(e))
    } finally {
      setBusy(undefined)
    }
  }

  return (
    <Box flexDirection="column" gap={1}>
      <Text dimColor>On {app.chain}. Short of signers here, it's proposed to the others.</Text>
      <Form key="edit" fields={fields} initial={step.values} onSubmit={review} busy={busy} error={error} submitLabel="Review" />
    </Box>
  )
}
