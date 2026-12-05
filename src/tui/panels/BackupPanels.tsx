import { readFile, stat, writeFile } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { Box, Text, useInput } from 'ink'
import { useState } from 'react'
import { decryptSecret, importWallet, secretToString } from '@/lib/ethnym-wallet'
import { type BackupCounts, backupFileName, createBackup, createPlainBackup, isPlainBackup, openBackup, openPlainBackup, restoreBackup } from '../../lib/backup'
import { normalizeSecret, withWalletErrors } from '../../lib/wallets'
import { Form, type FormValues } from '../components/Form'
import { usePanel, useAppState } from '../state'
import { errorText, paint, track } from '../util'

const TOOLS = [
  { label: 'Encrypt', value: 'encrypt' },
  { label: 'Decrypt', value: 'decrypt' },
]

/** The keystore tool: a phrase or key to a keystore file and back. Nothing is saved as a wallet. */
export function KeystorePanel() {
  const { active } = usePanel()
  const [busy, setBusy] = useState<string>()
  const [error, setError] = useState<string>()
  const [result, setResult] = useState<string[]>()
  const [round, setRound] = useState(0)
  useInput(
    () => {
      setResult(undefined)
      setRound((r) => r + 1)
    },
    { isActive: active && result !== undefined },
  )

  if (result) {
    return (
      <Box flexDirection="column" gap={1}>
        {result.map((line) => (
          <Text key={line}>{line}</Text>
        ))}
        <Text dimColor>Any key to clear.</Text>
      </Box>
    )
  }

  const fields = (v: FormValues) =>
    v.tool === 'decrypt'
      ? [
          { key: 'tool', label: 'Tool', kind: 'choice' as const, options: TOOLS },
          { key: 'path', label: 'Keystore file (.json)', kind: 'text' as const },
          { key: 'password', label: 'Password', kind: 'secret' as const },
        ]
      : [
          { key: 'tool', label: 'Tool', kind: 'choice' as const, options: TOOLS },
          { key: 'name', label: 'Name', kind: 'text' as const },
          { key: 'secret', label: 'Secret phrase or private key', kind: 'secret' as const },
          { key: 'password', label: 'Password', kind: 'secret' as const },
          { key: 'confirm', label: 'Password again', kind: 'secret' as const },
        ]

  const submit = async (v: FormValues) => {
    setError(undefined)
    try {
      if (v.tool === 'decrypt') {
        setBusy('Reading the keystore file…')
        let json: Parameters<typeof decryptSecret>[0]
        try {
          json = JSON.parse(await readFile((v.path ?? '').trim(), 'utf8'))
        } catch {
          throw new Error("Can't read that file as JSON")
        }
        setBusy('Decrypting the keystore with its password…')
        await paint()
        const secret = withWalletErrors(() => decryptSecret(json, v.password ?? ''))
        return setResult(['Anyone who sees this controls the wallet:', secretToString(secret)])
      }
      if (v.password !== v.confirm) throw new Error("The passwords don't match")
      setBusy('Encrypting it with your password…')
      await paint()
      const record = withWalletErrors(() => importWallet(normalizeSecret(v.secret ?? '').secret, v.password ?? '', v.name ?? ''))
      const file = resolve(`${(v.name ?? '').replace(/ /g, '-')}-DO_NOT_DELETE.json`)
      await writeFile(file, `${JSON.stringify(record, null, 2)}\n`, { mode: 0o600 })
      setResult([`Wrote ${file}`, `Address: ${record.address}`])
    } catch (e) {
      setError(errorText(e))
    } finally {
      setBusy(undefined)
    }
  }

  return (
    <Box flexDirection="column" gap={1}>
      <Text dimColor>Convert a secret phrase or private key to a keystore file, and back.</Text>
      <Form key={round} fields={fields} initial={{ tool: 'encrypt' }} onSubmit={submit} busy={busy} error={error} submitLabel="Go" />
    </Box>
  )
}

const ACTIONS = [
  { label: 'Export', value: 'export' },
  { label: 'Export plain JSON', value: 'export-plain' },
  { label: 'Restore', value: 'restore' },
]

/** Full-device backup: export (encrypted in the web wallet's format, or plain JSON), and restore (merging). */
export function DeviceBackupPanel() {
  const app = useAppState()
  const { active } = usePanel()
  const [busy, setBusy] = useState<string>()
  const [error, setError] = useState<string>()
  const [result, setResult] = useState<string>()
  const [round, setRound] = useState(0)
  useInput(
    () => {
      setResult(undefined)
      setRound((r) => r + 1)
    },
    { isActive: active && result !== undefined },
  )

  if (result) {
    return (
      <Box flexDirection="column" gap={1}>
        <Text color="green">{result}</Text>
        <Text dimColor>Any key to go on.</Text>
      </Box>
    )
  }

  const fields = (v: FormValues) =>
    v.action === 'restore'
      ? [
          { key: 'action', label: 'Backup', kind: 'choice' as const, options: ACTIONS },
          { key: 'path', label: 'Backup file (.json)', kind: 'text' as const },
          { key: 'password', label: 'Backup password (none for a plain backup)', kind: 'secret' as const, optional: true },
        ]
      : v.action === 'export-plain'
        ? [
            { key: 'action', label: 'Backup', kind: 'choice' as const, options: ACTIONS },
            { key: 'path', label: 'Folder or file', kind: 'text' as const, optional: true, placeholder: '.' },
            {
              key: 'ok',
              label: 'Anyone with this file sees your addresses, contacts, transactions and Safes (wallet keys stay encrypted). Write it?',
              kind: 'choice' as const,
              options: [
                { label: 'No', value: 'no' },
                { label: 'Yes', value: 'yes' },
              ],
            },
          ]
        : [
          { key: 'action', label: 'Backup', kind: 'choice' as const, options: ACTIONS },
          { key: 'path', label: 'Folder or file', kind: 'text' as const, optional: true, placeholder: '.' },
          { key: 'password', label: 'Backup password', kind: 'secret' as const },
          { key: 'confirm', label: 'Password again', kind: 'secret' as const },
        ]

  const submit = async (v: FormValues) => {
    setError(undefined)
    try {
      if (v.action === 'restore') {
        setBusy('Reading the backup file…')
        let json: unknown
        try {
          json = JSON.parse(await readFile((v.path ?? '').trim(), 'utf8'))
        } catch {
          throw new Error("Can't read that file as JSON")
        }
        const counts = isPlainBackup(json)
          ? await track(setBusy, 'Reading the backup…', async () => restoreBackup(openPlainBackup(json)))
          : await track(setBusy, 'Decrypting the backup…', async () => restoreBackup(await openBackup(json, v.password ?? '')))
        app.refresh()
        return setResult(
          `Restored ${counts.wallets.added} wallets, ${counts.contacts.added} contacts, ${counts.transactions.added} sent transactions, ${counts.safes.added} Safes (already here: ${counts.wallets.skipped} wallets)`,
        )
      }
      const plain = v.action === 'export-plain'
      if (plain && v.ok !== 'yes') throw new Error('Not written: choose Yes to write a plain backup')
      if (!plain && v.password !== v.confirm) throw new Error("The passwords don't match")
      const out = (v.path ?? '').trim() || '.'
      const isDir = await stat(out).then((s) => s.isDirectory(), () => false)
      const file = resolve(isDir ? join(out, backupFileName(new Date(), { plain })) : out)
      const { backup, counts } = await track(setBusy, 'Gathering wallets, contacts, settings, transactions and Safes…', async (): Promise<{ backup: unknown; counts: BackupCounts }> =>
        plain ? createPlainBackup() : createBackup(v.password ?? ''),
      )
      setBusy(`Writing ${file}…`)
      await writeFile(file, `${JSON.stringify(backup, null, 2)}\n`, { mode: 0o600 })
      setResult(`Wrote ${file}${plain ? ' (plain JSON)' : ''}: ${counts.wallets} wallets, ${counts.contacts} contacts, ${counts.transactions} sent transactions, ${counts.safes} Safes`)
    } catch (e) {
      setError(errorText(e))
    } finally {
      setBusy(undefined)
    }
  }

  return (
    <Box flexDirection="column" gap={1}>
      <Text dimColor>Everything on this device in one file: encrypted with a backup password (the web wallet's format), or plain JSON.</Text>
      <Form key={round} fields={fields} initial={{ action: 'export', ok: 'no' }} onSubmit={submit} busy={busy} error={error} submitLabel="Go" />
    </Box>
  )
}
