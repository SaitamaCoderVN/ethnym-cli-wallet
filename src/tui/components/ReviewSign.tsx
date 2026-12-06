import { Box, Text } from 'ink'
import { useEffect, useState } from 'react'
import { walletLabel } from '@/lib/wallet-meta'
import { PUBLIC_MESSAGE } from '../../lib/message'
import type { PreparedSend } from '../../lib/send'
import { type Asks, askInsteadOfTouchId, signFields, signingMessage, typedPasswords, whoAsks } from '../signing'
import { useAppState } from '../state'
import { errorText, isTouchIdFailure, track } from '../util'
import { Form, type FormValues } from './Form'

export type Passwords = { password?: string | undefined; stationPassword?: string | undefined }

/**
 * A send's review: who sends it, what it does (worked out from the
 * transaction itself), and the passwords it needs, if any. `onSign` signs and
 * sends with them; when Touch ID is cancelled or can't ask, the password is
 * asked for instead. Esc calls `onCancel`.
 */
export function ReviewSign({ prepared, onSign, onCancel }: { prepared: PreparedSend; onSign: (passwords: Passwords) => Promise<void>; onCancel: () => void }) {
  const payer = prepared.sponsorship?.gasStation ?? null
  const { fail } = useAppState()
  const [asks, setAsks] = useState<Asks | null>(null)
  const [busy, setBusy] = useState<string>()
  const [error, setError] = useState<string>()

  useEffect(() => {
    let live = true
    whoAsks(prepared.wallet, payer)
      .then((a) => live && setAsks(a))
      .catch(fail)
    return () => {
      live = false
    }
  }, [prepared, payer, fail])

  if (!asks) return null
  const to = prepared.recipient.ensName ?? prepared.recipient.walletLabel
  const sign = async (v: FormValues) => {
    setError(undefined)
    try {
      await track(setBusy, signingMessage(asks), () => onSign(typedPasswords(asks, v)))
    } catch (e) {
      const more = isTouchIdFailure(e) ? await askInsteadOfTouchId(asks, prepared.wallet, payer) : asks
      if (more.wallet !== asks.wallet || more.station !== asks.station) {
        // Touch ID was cancelled or couldn't ask: the password works too.
        setAsks(more)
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
        {to && (
          <Text dimColor>
            ({to} is {prepared.recipient.address})
          </Text>
        )}
        {prepared.message && <Text color="yellow">{PUBLIC_MESSAGE}</Text>}
        {!prepared.network && <Text color="yellow">Offline: it will be signed, not sent.</Text>}
      </Box>
      {/* Keyed: the asks change after a Touch ID failure, and React would reuse the old fields. */}
      <Form
        key={`review-${asks.wallet}-${asks.station}`}
        fields={signFields(asks, prepared.wallet, payer)}
        onSubmit={sign}
        onCancel={onCancel}
        busy={busy}
        error={error}
        submitLabel={prepared.network ? 'Sign and send' : 'Sign'}
      />
    </Box>
  )
}
