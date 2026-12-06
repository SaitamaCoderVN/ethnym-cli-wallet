import { Box, Text } from 'ink'
import { useEffect, useRef, useState } from 'react'
import { useLoad, useStateFor } from '../data'
import { type Hex, parseGwei } from 'viem'
import { isPasskeyWallet, walletLabel } from '@/lib/wallet-meta'
import { findToken } from '../../lib/assets'
import { chains } from '../../lib/chains'
import { WalletError } from '../../lib/errors'
import { prepareCancel, prepareSpeedUp } from '../../lib/replace'
import {
  type Asset,
  type Broadcast,
  executeSend,
  type OfflineFees,
  type PreparedSend,
  parseRawTransaction,
  prepareMessage,
  prepareRawSend,
  prepareSend,
  type SendResult,
  type Speed,
} from '../../lib/send'
import { loadGasStation } from '../../lib/gas-station'
import { Form, type FormValues } from '../components/Form'
import { type Passwords, ReviewSign } from '../components/ReviewSign'
import { Busy } from '../components/Spinner'
import { usePanel, useAppState } from '../state'
import { withProgress } from '../../lib/progress'
import { errorText, track } from '../util'
import { useKeys } from '../keys'

/** In place of a pending transaction: the send form's "change it". */
type Replacing = { hash: Hex; nonce: number }

type Step =
  | { kind: 'form'; values: FormValues; replace?: Replacing | undefined; back?: Step | undefined }
  | { kind: 'review'; prepared: PreparedSend; values: FormValues; back: Step }
  | { kind: 'sent'; prepared: PreparedSend; sent: Broadcast; values: FormValues; error?: string | undefined }
  | { kind: 'done'; result: SendResult; prepared: PreparedSend }

const START: FormValues = { what: 'native', speed: 'normal' }

/** A new wallet or chain starts a new send: back to the form, with what was typed. */
const toForm = (s: Step): Step => (s.kind === 'form' && !s.replace ? s : { kind: 'form', values: s.kind === 'review' || s.kind === 'form' ? s.values : START })
const noError = () => undefined

export function SendPanel() {
  const app = useAppState()
  const { active, setHint } = usePanel()
  const wallet = app.active
  // What a send belongs to: the wallet and chain it's from.
  const key = `${wallet?.id}:${wallet?.address}:${app.chain}`
  const [step, setStep] = useStateFor<Step>(key, toForm, { kind: 'form', values: START })
  const [busy, setBusy] = useState<string>()
  const [error, setError] = useStateFor<string | undefined>(key, noError, undefined)
  const station = useLoad('', loadGasStation).data ?? null
  /** The transaction whose outcome ends the wait: the last one broadcast. */
  const watching = useRef<Hex | null>(null)
  // For callbacks that outlive a render: the key now. A send started for
  // another wallet or chain no longer changes what's shown.
  const keyNow = useRef(key)
  useEffect(() => {
    keyNow.current = key
  }, [key])


  useEffect(() => setHint(step.kind === 'sent' ? 's speed up · c cancel · e send something else instead' : undefined), [step.kind, setHint])

  /** Prepares a speed-up or cancel of the transaction waiting now, and reviews it. */
  const replaceWith = async (sent: Extract<Step, { kind: 'sent' }>, kind: 'speed-up' | 'cancel') => {
    setError(undefined)
    try {
      const input = { hash: sent.sent.hash, chain: sent.prepared.chain, wallet: wallet ?? undefined }
      const prepared = await track(setBusy, kind === 'speed-up' ? 'Preparing the speed-up…' : 'Preparing the cancel…', () =>
        kind === 'speed-up' ? prepareSpeedUp(input) : prepareCancel(input),
      )
      setStep({ kind: 'review', prepared, values: sent.values, back: sent })
    } catch (e) {
      setStep({ ...sent, error: errorText(e) })
    } finally {
      setBusy(undefined)
    }
  }

  useKeys(
    (input) => {
      if (step.kind === 'done') {
        watching.current = null
        return setStep({ kind: 'form', values: START })
      }
      if (step.kind !== 'sent' || busy) return
      if (input === 's') void replaceWith(step, 'speed-up')
      if (input === 'c') void replaceWith(step, 'cancel')
      if (input === 'e') {
        setError(undefined)
        setStep({ kind: 'form', values: step.values, replace: { hash: step.sent.hash, nonce: step.sent.nonce }, back: step })
      }
    },
    { isActive: active && (step.kind === 'done' || step.kind === 'sent') },
  )

  /**
   * Signs and sends, then shows it waiting to be mined; resolves once it's
   * broadcast (or signed, offline), and rejects when it couldn't be sent.
   * Its outcome counts only while it's the one being watched: a speed-up
   * sent meanwhile is watched instead.
   */
  const sign = (prepared: PreparedSend, values: FormValues) => (passwords: Passwords) =>
    new Promise<void>((resolve, reject) => {
      let sent: Broadcast | undefined
      const signedFor = key
      const shown = () => keyNow.current === signedFor
      const done = (result: SendResult) => {
        if (!shown()) return
        watching.current = null
        setStep({ kind: 'done', result, prepared })
        app.refresh()
      }
      executeSend(
        prepared,
        { password: passwords.password },
        {
          gasStationPassword: passwords.stationPassword,
          onBroadcast: (b) => {
            sent = b
            if (shown()) {
              watching.current = b.hash
              setStep({ kind: 'sent', prepared, sent: b, values })
            }
            resolve()
          },
        },
      ).then(
        (result) => {
          if (!sent) {
            done(result)
            resolve()
          } else if (watching.current === sent.hash) done(result)
        },
        (e) => {
          if (!sent) return reject(e)
          const hash = sent.hash
          if (shown() && watching.current === hash) setStep((s) => (s.kind === 'sent' && s.sent.hash === hash ? { ...s, error: errorText(e) } : s))
        },
      )
    })

  if (!wallet) return <Text dimColor>Select a wallet in Wallets to send from it.</Text>
  if (isPasskeyWallet(wallet)) return <Text color="yellow">{walletLabel(wallet)} is a passkey wallet: only the web wallet can sign with it.</Text>

  const symbol = chains[app.chain].nativeCurrency.symbol

  if (step.kind === 'done') {
    const { result } = step
    return (
      <Box flexDirection="column" gap={1}>
        {!result.broadcast ? (
          <Box flexDirection="column">
            <Text color="green">Signed, not sent (offline mode). Broadcast it from an online machine:</Text>
            <Text>ethnym broadcast {result.signedTransaction}</Text>
          </Box>
        ) : result.replacedBy ? (
          <Box flexDirection="column">
            <Text color="yellow">Mined instead: {result.replacedBy}</Text>
            <Text dimColor>It had the same nonce, so {result.hash} can't be mined now.</Text>
          </Box>
        ) : (
          <Text color="green">
            {result.status === 'success' ? 'Confirmed' : 'Sent'}: {result.hash}
          </Text>
        )}
        {result.broadcast && !result.replacedBy && result.explorerUrl && <Text dimColor>{result.explorerUrl}</Text>}
        {step.prepared.sponsorship && <Text dimColor>The gas station, {walletLabel(step.prepared.sponsorship.gasStation)}, paid the fee.</Text>}
        <Text dimColor>Signed with {result.signedWith === 'agent' ? 'the ethnym agent' : 'the password'}. Any key for a new send.</Text>
      </Box>
    )
  }

  if (step.kind === 'sent') {
    const { sent, prepared } = step
    const what = prepared.replaces?.kind === 'speed-up' ? 'Sped up' : prepared.replaces?.kind === 'cancel' ? 'Cancel sent' : 'Sent'
    return (
      <Box flexDirection="column" gap={1}>
        <Box flexDirection="column">
          <Text color="green">
            {what}: {sent.hash}
          </Text>
          {sent.explorerUrl && <Text dimColor>{sent.explorerUrl}</Text>}
        </Box>
        {busy ? <Busy message={busy} /> : <Waiting key={step.sent.hash} />}
        {step.error && <Text color="red">{step.error}</Text>}
        <Text dimColor>
          Taking too long? s sends it again with a higher fee; c cancels it (0 {symbol} to yourself, with its nonce); e sends something else in its place.
        </Text>
      </Box>
    )
  }

  if (step.kind === 'review') {
    return <ReviewSign key={step.prepared.transaction.nonce + step.prepared.description.join()} prepared={step.prepared} onSign={sign(step.prepared, step.values)} onCancel={() => setStep(step.back)} />
  }

  // A wallet delegated to Calibur or Ambire can have the gas station send for it (gas-station.ts).
  const canSponsor = !app.offline && station !== null && station.address.toLowerCase() !== wallet.address.toLowerCase()
  const replace = step.replace
  const fields = (v: FormValues) => {
    const what = v.what ?? 'native'
    return [
      {
        key: 'what',
        label: 'Send',
        kind: 'choice' as const,
        options: [
          { label: symbol, value: 'native' },
          { label: 'Token', value: 'erc20' },
          { label: 'NFT', value: 'erc721' },
          { label: 'Message', value: 'message' },
          // Raw JSON sets its own nonce.
          ...(replace ? [] : [{ label: 'Raw JSON', value: 'raw' }]),
        ],
      },
      ...(what === 'erc20' ? [{ key: 'token', label: 'Token (symbol or contract address)', kind: 'text' as const, placeholder: 'USDC' }] : []),
      ...(what === 'erc721'
        ? [
            { key: 'collection', label: 'Collection (contract address)', kind: 'text' as const },
            { key: 'tokenId', label: 'Token id', kind: 'text' as const },
          ]
        : []),
      ...(what === 'raw'
        ? [{ key: 'json', label: 'Transaction JSON: to, chainId, value, data… (paste)', kind: 'text' as const }]
        : [{ key: 'to', label: 'To (address, ENS name, wallet or contact)', kind: 'text' as const }]),
      ...(what === 'native' || what === 'erc20' ? [{ key: 'amount', label: 'Amount (or max)', kind: 'text' as const }] : []),
      ...(what === 'native' || what === 'message'
        ? [{ key: 'message', label: 'Message (public on-chain, for good)', kind: 'text' as const, optional: what === 'native' }]
        : []),
      ...(what === 'raw'
        ? []
        : [
            {
              key: 'speed',
              label: replace ? 'Speed (at least 10% more than the pending one pays)' : 'Speed',
              kind: 'choice' as const,
              options: [
                { label: 'Slow', value: 'slow' },
                { label: 'Normal', value: 'normal' },
                { label: 'Fast', value: 'fast' },
              ],
            },
          ]),
      ...(canSponsor && what !== 'raw'
        ? [
            {
              key: 'payer',
              label: 'Network fee paid by',
              kind: 'choice' as const,
              options: [
                { label: walletLabel(wallet), value: 'self' },
                { label: `The gas station, ${walletLabel(station)}`, value: 'station' },
              ],
            },
          ]
        : []),
      ...(app.offline && what !== 'raw'
        ? [
            { key: 'nonce', label: 'Nonce (offline)', kind: 'text' as const },
            { key: 'gas', label: 'Gas limit (offline)', kind: 'text' as const, placeholder: '21000' },
            { key: 'maxFee', label: 'Max fee, gwei (offline)', kind: 'text' as const },
            { key: 'priorityFee', label: 'Priority fee, gwei (offline)', kind: 'text' as const },
          ]
        : []),
    ]
  }

  const review = async (v: FormValues) => {
    setBusy(v.what === 'raw' ? 'Checking the transaction…' : `Checking the send to ${(v.to ?? '').trim()}…`)
    setError(undefined)
    try {
      await withProgress(setBusy, async () => {
        const sponsored = canSponsor && v.payer === 'station'
        const common = {
          wallet,
          chain: app.chain,
          to: v.to ?? '',
          speed: (v.speed as Speed) ?? 'normal',
          offline: app.offline ? offlineFees(v) : undefined,
          gasStation: sponsored,
          replace: replace?.hash,
        }
        let prepared: PreparedSend
        if (v.what === 'raw') {
          prepared = await prepareRawSend(wallet, parseRawTransaction(v.json ?? ''))
        } else if (v.what === 'message') {
          prepared = await prepareMessage({ ...common, message: v.message ?? '' })
        } else {
          const asset: Asset =
            v.what === 'erc20'
              ? { kind: 'erc20', token: await findToken(app.chain, v.token ?? '') }
              : v.what === 'erc721'
                ? { kind: 'erc721', contract: (v.collection ?? '').trim() as `0x${string}`, tokenId: parseTokenId(v.tokenId) }
                : { kind: 'native' }
          prepared = await prepareSend({ ...common, asset, amount: v.amount, message: asset.kind === 'native' ? v.message : undefined })
        }
        setStep({ kind: 'review', prepared, values: v, back: { ...step, values: v } })
      })
    } catch (e) {
      setError(errorText(e))
    } finally {
      setBusy(undefined)
    }
  }

  return (
    <Box flexDirection="column" gap={1}>
      {replace ? (
        <Box flexDirection="column">
          <Text color="yellow">In place of {replace.hash}</Text>
          <Text dimColor>Its nonce ({replace.nonce}), with a higher fee: only one of the two can be mined. Esc goes back.</Text>
        </Box>
      ) : (
        <Text dimColor>
          From {walletLabel(wallet)} on {app.chain}
        </Text>
      )}
      <Form
        key={replace ? `replace-${replace.hash}` : 'edit'}
        fields={fields}
        initial={step.values}
        onSubmit={review}
        onCancel={step.back ? () => setStep(step.back!) : undefined}
        busy={busy}
        error={error}
        submitLabel="Review"
      />
    </Box>
  )
}

/** "Waiting for it to be mined (12s)…", counting from when it's shown: key it by what it waits for. */
function Waiting() {
  const [start] = useState(() => Date.now())
  const [now, setNow] = useState(() => Date.now())
  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), 1000)
    return () => clearInterval(timer)
  }, [])
  return <Busy message={`Waiting for it to be mined (${Math.max(0, Math.round((now - start) / 1000))}s)…`} />
}

function parseTokenId(text: string | undefined): bigint {
  if (!/^\d+$/.test((text ?? '').trim())) throw new WalletError('INVALID_INPUT', 'The token id must be a whole number')
  return BigInt((text ?? '').trim())
}

function offlineFees(v: FormValues): OfflineFees {
  try {
    return {
      nonce: Number.parseInt(v.nonce ?? '', 10),
      gas: BigInt((v.gas ?? '').trim()),
      maxFeePerGas: parseGwei((v.maxFee ?? '').trim()),
      maxPriorityFeePerGas: parseGwei((v.priorityFee ?? '').trim()),
    }
  } catch {
    throw new WalletError('INVALID_INPUT', 'Offline signing needs the nonce, gas limit and fees as numbers')
  }
}
