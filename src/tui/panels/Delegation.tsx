import { Box, Text, useInput } from 'ink'
import { useEffect, useState } from 'react'
import { getAddress, isAddressEqual } from 'viem'
import { isPasskeyWallet, walletLabel } from '@/lib/wallet-meta'
import { type Delegate, DELEGATES, DELEGATION_ABOUT, delegateName } from '../../lib/delegates'
import { type DelegationResult, type DelegationState, delegationState, executeDelegation, type PreparedDelegation, prepareDelegation, stateText } from '../../lib/delegation'
import { loadGasStation } from '../../lib/gas-station'
import type { Wallet } from '@/types/wallet'
import { Form, type FormValues } from '../components/Form'
import { moveCursor, ScrollList } from '../components/ScrollList'
import { usePanel, useAppState } from '../state'
import { errorText, isTouchIdFailure, type Status, toneColor, track } from '../util'
import { type Asks, askInsteadOfTouchId, signFields, signingMessage, typedPasswords, whoAsks } from '../signing'

type Step = { kind: 'list' } | { kind: 'review'; prepared: PreparedDelegation; asks: Asks } | { kind: 'done'; result: DelegationResult; prepared: PreparedDelegation }

/** The selected wallet's delegation on the current chain (EIP-7702): the three contracts, and changing or removing it. */
export function DelegationPanel() {
  const app = useAppState()
  const { active, setHint } = usePanel()
  const [step, setStep] = useState<Step>({ kind: 'list' })
  const [cursor, setCursor] = useState(0)
  const [state, setState] = useState<DelegationState>()
  const [busy, setBusy] = useState<string>()
  const [status, setStatus] = useState<Status>()
  const [error, setError] = useState<string>()
  const [station, setStation] = useState<Wallet | null>(null)
  /** The gas station sends the change and pays (g). */
  const [byStation, setByStation] = useState(false)
  const wallet = app.active
  const usable = wallet && !isPasskeyWallet(wallet) && !app.offline
  const canSponsor = !!wallet && station !== null && station.address.toLowerCase() !== wallet.address.toLowerCase()

  useEffect(() => {
    loadGasStation().then(setStation)
  }, [app.revision])
  useEffect(() => {
    if (!canSponsor) setByStation(false)
  }, [canSponsor])

  // What it delegates to now: read again for a new wallet, chain, or change.
  useEffect(() => {
    setState(undefined)
    setStep({ kind: 'list' })
    if (!wallet || app.offline) return
    let current = true
    delegationState(getAddress(wallet.address), app.chain)
      .then((s) => current && setState(s))
      .catch((e) => current && setStatus({ tone: 'error', text: errorText(e) }))
    return () => {
      current = false
    }
  }, [wallet?.address, app.chain, app.offline, app.revision])

  const delegated = state?.kind === 'delegated'
  useEffect(() => {
    if (step.kind === 'list') {
      setHint(usable ? `↑↓ move · enter delegate to it${delegated ? ' · r remove the delegation' : ''}${canSponsor ? ' · g who pays' : ''}` : undefined)
    }
    else if (step.kind === 'done') setHint('any key: back')
    else setHint(undefined)
  }, [setHint, step.kind, usable, delegated, canSponsor])

  const review = async (delegate: Delegate | null) => {
    if (!wallet) return
    setStatus(undefined)
    setError(undefined)
    try {
      const prepared = await track(setBusy, delegate ? `Checking the delegation to ${delegate.name}…` : 'Checking the removal…', () =>
        prepareDelegation({ wallet, chain: app.chain, delegate, gasStation: byStation }),
      )
      setStep({ kind: 'review', prepared, asks: await whoAsks(wallet, prepared.gasStation) })
    } catch (e) {
      setStatus({ tone: 'error', text: errorText(e) })
    } finally {
      setBusy(undefined)
    }
  }

  useInput(
    (input, key) => {
      if (step.kind === 'done') {
        setStep({ kind: 'list' })
        return app.refresh()
      }
      const moved = moveCursor(input, key, cursor, DELEGATES.length)
      if (moved !== undefined) return setCursor(moved)
      if (key.return) return review(DELEGATES[cursor]!)
      if (input === 'r' && delegated) return review(null)
      if (input === 'g' && canSponsor) return setByStation((b) => !b)
    },
    { isActive: active && !busy && !!usable && step.kind !== 'review' },
  )

  if (!wallet) return <Text dimColor>Select a wallet in Wallets to see its delegation.</Text>
  if (isPasskeyWallet(wallet)) return <Text color="yellow">{walletLabel(wallet)} is a passkey wallet: only the web wallet can sign with it.</Text>

  const account = (
    <Box flexDirection="column">
      <Text>
        {walletLabel(wallet)} on {app.chain}
      </Text>
      <Text>{getAddress(wallet.address)}</Text>
    </Box>
  )

  if (step.kind === 'done') {
    const { result, prepared } = step
    return (
      <Box flexDirection="column" gap={1}>
        <Text color="green">
          {prepared.delegate ? `Delegated to ${prepared.delegate.name}` : 'Removed the delegation'}
          {result.status === 'success' ? '' : ' (sent, not waited for)'}: {result.hash}
        </Text>
        {result.explorerUrl && <Text dimColor>{result.explorerUrl}</Text>}
        {prepared.gasStation && <Text dimColor>The gas station, {walletLabel(prepared.gasStation)}, paid the fee.</Text>}
        <Text dimColor>Signed with {result.signedWith === 'agent' ? 'the ethnym agent' : 'the password'}. Any key to go back.</Text>
      </Box>
    )
  }

  if (step.kind === 'review') {
    const { prepared, asks } = step
    const send = async (v: FormValues) => {
      setError(undefined)
      try {
        const { password, stationPassword } = typedPasswords(asks, v)
        const result = await track(setBusy, signingMessage(asks), () => executeDelegation(prepared, { password }, { gasStationPassword: stationPassword }))
        setStep({ kind: 'done', result, prepared })
      } catch (e) {
        const more = isTouchIdFailure(e) ? await askInsteadOfTouchId(asks, prepared.wallet, prepared.gasStation) : asks
        if (more.wallet !== asks.wallet || more.station !== asks.station) {
          // Touch ID was cancelled or couldn't ask: the password works too.
          setStep({ ...step, asks: more })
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
          <Text>Account: {walletLabel(prepared.wallet)}</Text>
          <Text>         {prepared.wallet.address}</Text>
          {prepared.description.map((line) => (
            <Text key={line} color={line.includes('WARNING') ? 'yellow' : undefined}>
              {line}
            </Text>
          ))}
        </Box>
        <Form
          key={`review-${asks.wallet}-${asks.station}`}
          fields={signFields(asks, prepared.wallet, prepared.gasStation)}
          onSubmit={send}
          onCancel={() => setStep({ kind: 'list' })}
          busy={busy}
          error={error}
          submitLabel="Sign and send"
        />
      </Box>
    )
  }

  const selected = DELEGATES[cursor]!
  const isCurrent = (d: Delegate) => state?.kind === 'delegated' && isAddressEqual(state.contract, d.address)
  return (
    <Box flexDirection="column" gap={1}>
      {account}
      <Text dimColor>{DELEGATION_ABOUT}</Text>
      {app.offline ? (
        <Text color="yellow">Offline mode: delegations are read and changed online only.</Text>
      ) : (
        <Box flexDirection="column">
          <Text>Now: {state ? stateText(state) : <Text dimColor>checking…</Text>}</Text>
          {canSponsor && (
            <Text>
              Network fee paid by: {byStation ? `the gas station, ${walletLabel(station!)}` : walletLabel(wallet)}
              <Text dimColor> (g to switch)</Text>
            </Text>
          )}
        </Box>
      )}
      <ScrollList
        index={cursor}
        active={active}
        height={DELEGATES.length}
        items={DELEGATES.map((d) => ({
          key: d.id,
          node: (
            <Box flexDirection="column">
              <Text bold={d === selected}>
                {delegateName(d)}
                {isCurrent(d) ? <Text color="green"> (current)</Text> : null}
              </Text>
              <Text dimColor>{d.address}</Text>
              <Text>{d.summary}</Text>
            </Box>
          ),
        }))}
      />
      <Box flexDirection="column">
        {[...selected.details, selected.source].map((line) => (
          // A bullet beside the text, so wrapped lines stay indented under it.
          <Box key={line}>
            <Text dimColor>· </Text>
            <Text dimColor>{line}</Text>
          </Box>
        ))}
      </Box>
      {busy && <Text color="yellow">{busy}</Text>}
      {status && !busy && <Text color={toneColor[status.tone]}>{status.text}</Text>}
    </Box>
  )
}
