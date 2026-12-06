import { mkdir, writeFile } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { Box, Text } from 'ink'
import { useEffect, useState } from 'react'
import { addedShareLabel, extractShares, type ShareLabel, shareFileName, shareText, shareTitle } from '@/lib/shamir-share-text'
import { createShamirBackup, openShamirWallet } from '@/lib/shamir-wallet'
import { passphraseError, shareProgress } from '@/lib/slip39'
import type { ShamirWallet } from '@/types/wallet'
import { qrRows } from '../../lib/qr-text'
import { describeScheme, SCHEME_PRESETS, toSlip39 } from '../../lib/shamir-scheme'
import { Form, type FormValues } from '../components/Form'
import { usePanel } from '../state'
import { errorText, track } from '../util'
import { useKeys } from '../keys'

type Share = { label: ShareLabel; words: string }

/** Makes a new wallet as SLIP-39 shares. Nothing is saved: the shares are the wallet. */
export function ShamirCreate({ onDone }: { onDone: () => void }) {
  const { active, setTyping } = usePanel()
  const [shares, setShares] = useState<{ list: Share[]; address: string; scheme: string; name: string }>()
  const [at, setAt] = useState(0)
  const [saved, setSaved] = useState<Set<number>>(new Set())
  const [qr, setQr] = useState(false)
  const [busy, setBusy] = useState<string>()
  const [error, setError] = useState<string>()
  const [note, setNote] = useState<string>()

  // While shares are on screen, number keys must not switch pages: that would lose them.
  useEffect(() => {
    if (!shares) return undefined
    setTyping(true)
    return () => setTyping(false)
  }, [shares, setTyping])

  useKeys(
    async (input, key) => {
      if (!shares) return
      if (key.leftArrow) return setAt((i) => Math.max(0, i - 1))
      if (key.rightArrow) return setAt((i) => Math.min(shares.list.length - 1, i + 1))
      if (input === 'c') return setQr((v) => !v)
      if (input === 'm') return setSaved((s) => new Set(s).add(at))
      if (input === 'w') {
        const dir = resolve(`${shares.name.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '') || 'shamir'}-shares`)
        await mkdir(dir, { recursive: true, mode: 0o700 })
        for (const share of shares.list) await writeFile(join(dir, shareFileName(share.label)), shareText(share.words, share.label), { mode: 0o600 })
        setSaved(new Set(shares.list.map((_, i) => i)))
        return setNote(`Wrote ${shares.list.length} files to ${dir}`)
      }
      if (key.return) {
        if (saved.size < shares.list.length && note !== 'leave') {
          setNote('leave')
          return
        }
        onDone()
      }
    },
    { isActive: active && shares !== undefined },
  )

  if (shares) {
    const share = shares.list[at]!
    return (
      <Box flexDirection="column" gap={1}>
        <Text bold>Shamir wallet {shares.address}</Text>
        <Text dimColor>{shares.scheme}</Text>
        <Text>
          <Text color="cyan">{shareTitle(share.label)}</Text>
          {saved.has(at) ? <Text color="green"> · saved</Text> : null}
          <Text dimColor>  ({at + 1} of {shares.list.length})</Text>
        </Text>
        {qr ? (
          <Box flexDirection="column">
            {qrRows(share.words).map((row, i) => (
              // biome-ignore lint/suspicious/noArrayIndexKey: rows are fixed
              <Text key={i} color="black" backgroundColor="white">
                {row}
              </Text>
            ))}
          </Box>
        ) : (
          <Text>{share.words}</Text>
        )}
        <Text dimColor>
          ←→ shares · m mark saved · c {qr ? 'words' : 'QR code'} · w write all to .txt files · enter done ({saved.size} of {shares.list.length} saved)
        </Text>
        {note === 'leave' ? (
          <Text color="yellow">Some shares aren't marked saved. Without enough of them the wallet is gone. Enter again to leave anyway.</Text>
        ) : note ? (
          <Text color="green">{note}</Text>
        ) : null}
      </Box>
    )
  }

  const submit = async (v: FormValues) => {
    const preset = SCHEME_PRESETS.find((p) => p.label === v.scheme)!.scheme
    try {
      const backup = await track(setBusy, 'Making a new secret and splitting it into shares…', () =>
        createShamirBackup(Number(v.strength) as 128 | 256, toSlip39(preset)),
      )
      const list = backup.groups.flatMap((words, groupIndex) =>
        words.map((w, memberIndex) => {
          const group = preset.groups[groupIndex]!
          return {
            words: w,
            label: {
              name: (v.name ?? '').trim(),
              groupIndex,
              groupCount: preset.groups.length,
              groupName: group.name,
              groupThreshold: preset.groupThreshold,
              memberIndex,
              memberCount: group.count,
              memberThreshold: group.threshold,
            },
          }
        }),
      )
      setShares({ list, address: backup.address, scheme: describeScheme(preset), name: v.name ?? '' })
    } catch (e) {
      setError(errorText(e))
      setBusy(undefined)
    }
  }

  return (
    <Box flexDirection="column" gap={1}>
      <Text bold>New Shamir wallet (SLIP-39)</Text>
      <Text dimColor>The shares are the wallet: nothing is saved on this device. Trezor and other SLIP-39 tools can restore it.</Text>
      <Form
        fields={[
          { key: 'scheme', label: 'How it splits', kind: 'choice', options: SCHEME_PRESETS.map((p) => ({ label: p.label, value: p.label })) },
          { key: 'strength', label: 'Share length', kind: 'choice', options: [{ label: '20 words', value: '128' }, { label: '33 words', value: '256' }] },
          { key: 'name', label: 'Name printed on the shares', kind: 'text', optional: true },
        ]}
        initial={{ scheme: '2 of 3' }}
        onSubmit={submit}
        onCancel={onDone}
        busy={busy}
        error={error}
        submitLabel="Make shares"
      />
    </Box>
  )
}

/** Opens a Shamir wallet for this session from enough shares. */
export function ShamirOpen({ onOpen, onCancel }: { onOpen: (wallet: ShamirWallet) => void; onCancel: () => void }) {
  const [shares, setShares] = useState<string[]>([])
  const [error, setError] = useState<string>()
  const [busy, setBusy] = useState<string>()
  const [entry, setEntry] = useState(0)

  let progress: ReturnType<typeof shareProgress> | undefined
  let problem: string | undefined
  try {
    progress = shareProgress(shares)
  } catch (e) {
    problem = errorText(e)
  }

  const add = (v: FormValues) => {
    const { shares: found, errors } = extractShares(v.share ?? '')
    if (!found.length) return setError(errors[0] ?? "That isn't a share")
    setError(undefined)
    setShares((s) => [...new Set([...s, ...found])])
    setEntry((n) => n + 1)
  }

  const open = async (v: FormValues) => {
    const passphrase = v.passphrase ?? ''
    const bad = passphrase ? passphraseError(passphrase) : undefined
    if (bad) return setError(bad)
    try {
      onOpen(await track(setBusy, 'Combining the shares…', () => openShamirWallet(progress!.selection, passphrase, (v.name ?? '').trim() || 'Shamir wallet')))
    } catch (e) {
      setError(errorText(e))
      setBusy(undefined)
    }
  }

  return (
    <Box flexDirection="column" gap={1}>
      <Text bold>Open with Shamir shares</Text>
      <Text dimColor>For this session only: nothing is saved, and closing it forgets it.</Text>
      {shares.map((s) => (
        <Text key={s} dimColor>
          ✓ {addedShareLabel(s)}…
        </Text>
      ))}
      {progress && progress.groups.length > 0 && (
        <Text>
          Groups: {progress.groups.filter((g) => g.complete).length} of {progress.groupThreshold} needed ·{' '}
          {progress.groups.map((g) => `group ${g.index + 1}: ${g.have} of ${g.threshold}`).join(', ')}
        </Text>
      )}
      {problem && <Text color="red">{problem}</Text>}
      {progress?.ready ? (
        <Form
          key="open"
          fields={[
            { key: 'name', label: 'Name', kind: 'text', optional: true, placeholder: 'Shamir wallet' },
            { key: 'passphrase', label: 'Passphrase (each one opens a different hidden wallet)', kind: 'secret', optional: true },
          ]}
          onSubmit={open}
          onCancel={onCancel}
          busy={busy}
          error={error}
          submitLabel="Open wallet"
        />
      ) : (
        <Form
          key={`share-${entry}`}
          fields={[{ key: 'share', label: `Share ${shares.length + 1} (paste its words)`, kind: 'secret' }]}
          onSubmit={add}
          onCancel={onCancel}
          error={error}
          submitLabel="Add share"
        />
      )}
    </Box>
  )
}
