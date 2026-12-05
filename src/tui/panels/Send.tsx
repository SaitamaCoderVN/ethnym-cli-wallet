import { Box, Text, useInput } from 'ink'
import { useEffect, useState } from 'react'
import { parseGwei } from 'viem'
import { isPasskeyWallet, walletLabel } from '@/lib/wallet-meta'
import { findToken } from '../../lib/assets'
import { chains } from '../../lib/chains'
import { WalletError } from '../../lib/errors'
import {
  type Asset,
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
import { signsWithoutPassword } from '../../lib/signer'
import { Form, type FormValues } from '../components/Form'
import { usePanel, useAppState } from '../state'
import { withProgress } from '../../lib/progress'
import { errorText, isTouchIdFailure, track } from '../util'
import { PUBLIC_MESSAGE } from '../../lib/message'

type Step =
  | { kind: 'form'; values: FormValues }
  | { kind: 'review'; prepared: PreparedSend; asks: boolean; values: FormValues }
  | { kind: 'done'; result: SendResult; prepared: PreparedSend }

export function SendPanel() {
  const app = useAppState()
  const { active } = usePanel()
  const [step, setStep] = useState<Step>({ kind: 'form', values: { what: 'native', speed: 'normal' } })
  const [busy, setBusy] = useState<string>()
  const [error, setError] = useState<string>()
  const wallet = app.active

  // A new wallet or chain starts a new send.
  useEffect(() => {
    setStep((s) => (s.kind === 'form' ? s : { kind: 'form', values: s.kind === 'review' ? s.values : { what: 'native', speed: 'normal' } }))
    setError(undefined)
  }, [wallet?.id, wallet?.address, app.chain])

  useInput(() => setStep({ kind: 'form', values: { what: 'native', speed: 'normal' } }), {
    isActive: active && step.kind === 'done',
  })

  if (!wallet) return <Text dimColor>Select a wallet in Wallets to send from it.</Text>
  if (isPasskeyWallet(wallet)) return <Text color="yellow">{walletLabel(wallet)} is a passkey wallet: only the web wallet can sign with it.</Text>

  const symbol = chains[app.chain].nativeCurrency.symbol

  if (step.kind === 'done') {
    const { result } = step
    return (
      <Box flexDirection="column" gap={1}>
        {result.broadcast ? (
          <Text color="green">{result.status === 'success' ? 'Confirmed' : 'Sent'}: {result.hash}</Text>
        ) : (
          <Box flexDirection="column">
            <Text color="green">Signed, not sent (offline mode). Broadcast it from an online machine:</Text>
            <Text>ethnym broadcast {result.signedTransaction}</Text>
          </Box>
        )}
        {result.broadcast && result.explorerUrl && <Text dimColor>{result.explorerUrl}</Text>}
        <Text dimColor>Signed with {result.signedWith === 'agent' ? 'the ethnym agent' : 'the password'}. Any key for a new send.</Text>
      </Box>
    )
  }

  if (step.kind === 'review') {
    const { prepared, asks } = step
    const to = prepared.recipient.ensName ?? prepared.recipient.walletLabel
    const send = async (v: FormValues) => {
      setError(undefined)
      try {
        const result = await track(setBusy, asks ? 'Decrypting the keystore…' : 'Signing…', () =>
          executeSend(prepared, { password: asks ? v.password : undefined }),
        )
        setStep({ kind: 'done', result, prepared })
        app.refresh()
      } catch (e) {
        if (!asks && isTouchIdFailure(e)) {
          // Touch ID was cancelled or couldn't ask: the password works too.
          setStep({ ...step, asks: true })
          setError(`${errorText(e)}. Type the password instead.`)
        } else setError(errorText(e))
      } finally {
        setBusy(undefined)
      }
    }
    return (
      <Box flexDirection="column" gap={1}>
        <Box flexDirection="column">
          <Text bold>Review</Text>
          <Text>From: {walletLabel(prepared.wallet)}</Text>
          <Text>      {prepared.wallet.address}</Text>
          {prepared.description.map((line) => (
            <Text key={line}>{line}</Text>
          ))}
          {to && <Text dimColor>({to} is {prepared.recipient.address})</Text>}
          {prepared.message && <Text color="yellow">{PUBLIC_MESSAGE}</Text>}
          {!prepared.network && <Text color="yellow">Offline: it will be signed, not sent.</Text>}
        </Box>
        {/* Keyed: the edit form sits in the same place, and React would reuse its state. */}
        <Form
          key="review"
          fields={
            asks
              ? [{ key: 'password', label: `Password for ${walletLabel(prepared.wallet)}`, kind: 'secret' }]
              : [{ key: 'go', label: 'Sign and send?', kind: 'choice', options: [{ label: 'Yes', value: 'yes' }] }]
          }
          onSubmit={send}
          onCancel={() => setStep({ kind: 'form', values: step.values })}
          busy={busy}
          error={error}
          submitLabel={prepared.network ? 'Sign and send' : 'Sign'}
        />
      </Box>
    )
  }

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
          { label: 'Raw JSON', value: 'raw' },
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
              label: 'Speed',
              kind: 'choice' as const,
              options: [
                { label: 'Slow', value: 'slow' },
                { label: 'Normal', value: 'normal' },
                { label: 'Fast', value: 'fast' },
              ],
            },
          ]),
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
      let prepared: PreparedSend
      if (v.what === 'raw') {
        prepared = await prepareRawSend(wallet, parseRawTransaction(v.json ?? ''))
      } else if (v.what === 'message') {
        prepared = await prepareMessage({
          wallet,
          chain: app.chain,
          to: v.to ?? '',
          message: v.message ?? '',
          speed: (v.speed as Speed) ?? 'normal',
          offline: app.offline ? offlineFees(v) : undefined,
        })
      } else {
        const asset: Asset =
          v.what === 'erc20'
            ? { kind: 'erc20', token: await findToken(app.chain, v.token ?? '') }
            : v.what === 'erc721'
              ? { kind: 'erc721', contract: (v.collection ?? '').trim() as `0x${string}`, tokenId: parseTokenId(v.tokenId) }
              : { kind: 'native' }
        prepared = await prepareSend({
          wallet,
          chain: app.chain,
          to: v.to ?? '',
          asset,
          amount: v.amount,
          message: asset.kind === 'native' ? v.message : undefined,
          speed: (v.speed as Speed) ?? 'normal',
          offline: app.offline ? offlineFees(v) : undefined,
        })
      }
      setStep({ kind: 'review', prepared, asks: !(await signsWithoutPassword(wallet)), values: v })
      })
    } catch (e) {
      setError(errorText(e))
    } finally {
      setBusy(undefined)
    }
  }

  return (
    <Box flexDirection="column" gap={1}>
      <Text dimColor>
        From {walletLabel(wallet)} on {app.chain}
      </Text>
      <Form key="edit" fields={fields} initial={step.values} onSubmit={review} busy={busy} error={error} submitLabel="Review" />
    </Box>
  )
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
