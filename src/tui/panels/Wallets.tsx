import { writeFile } from 'node:fs/promises'
import { resolve } from 'node:path'
import { Box, Text } from 'ink'
import { useEffect, useState } from 'react'
import { type Die, diceHash, diceToWalletSecret, formatRolls, normalizeRolls, rollWarnings } from '@/lib/dice-wallet'
import { secretToString } from '@/lib/ethnym-wallet'
import { shamirWalletAccount } from '@/lib/shamir-wallet'
import { canAddAccounts, canOpenHiddenWallet, type NewWalletKind, openHiddenWallet } from '@/lib/ethnym-wallet'
import { normalizeVanityPart, vanityError } from '@/lib/vanity-address'
import { findVanityKey } from '@/lib/vanity-search'
import {
  hasPassphrase,
  isPasskeyWallet,
  isShamirWallet,
  needsPassword,
  sessionWalletKind,
  walletAccountIndex,
  walletLabel,
  walletRecordStatus,
} from '@/lib/wallet-meta'
import type { Wallet } from '@/types/wallet'
import { WalletError } from '../../lib/errors'
import { qrRows } from '../../lib/qr-text'
import {
  createPasswordWallet,
  deleteWallet,
  exportFileName,
  importKeystores,
  importSecretWallet,
  revealSecret,
  walletAccounts,
  EXPORT_ALL_FILE_NAME,
  migrateWallets,
  withWalletErrors,
} from '../../lib/wallets'
import { hasTouchIdLink } from '../../lib/touchid-link'
import { Form, type FormValues } from '../components/Form'
import { moveCursor, ScrollList } from '../components/ScrollList'
import { usePanel, useAppState } from '../state'
import { BLANK_FOR_TOUCH_ID, errorText, knownPassword, passwordFor, type Status, toneColor, track } from '../util'
import { type AccountBrowser, openAccounts } from '../../lib/accounts'
import { AccountExplorer } from './Accounts'
import { ShamirCreate, ShamirOpen } from './Shamir'
import { useKeys } from '../keys'

type Mode =
  | 'list'
  | 'create'
  | 'import'
  | 'add-account'
  | 'hidden'
  | 'shamir-open'
  | 'shamir-create'
  | 'reveal'
  | 'delete'
  | 'receive'

const LIST_HINT = 'enter select · n new · i import · a accounts · h hidden · s shares · v receive · e export (E all) · r reveal · x delete'

export function WalletsPanel() {
  const app = useAppState()
  const { active, setHint } = usePanel()
  const [mode, setMode] = useState<Mode>('list')
  const [browser, setBrowser] = useState<AccountBrowser>()
  const [cursor, setCursor] = useState(0)
  const [status, setStatus] = useState<Status>()

  useEffect(() => {
    const shamir = app.session && isShamirWallet(app.session) ? ' · [ ] account' : ''
    setHint(mode === 'list' ? `${LIST_HINT}${app.session ? ` · c close${shamir}` : ''}` : undefined)
  }, [mode, app.session, setHint])

  const done = (message?: string) => {
    setMode('list')
    setStatus(message ? { tone: 'ok', text: message } : undefined)
    app.refresh()
  }

  const target = app.active
  const outdated = app.wallets.filter((w) => walletRecordStatus(w) === 'outdated').length
  const newer = app.wallets.filter((w) => walletRecordStatus(w) === 'newer').length
  const needsWallet = (next: Mode, check?: (w: Wallet) => string | undefined) => {
    if (!target) return setStatus({ tone: 'error', text: 'Select a wallet first' })
    const problem = check?.(target)
    if (problem) return setStatus({ tone: 'error', text: problem })
    setStatus(undefined)
    setMode(next)
  }

  useKeys(
    async (input, key) => {
      const moved = moveCursor(input, key, cursor, app.wallets.length)
      if (moved !== undefined) return setCursor(moved)
      if (key.return) {
        const wallet = app.wallets[cursor]
        if (wallet) {
          await app.select(wallet)
          setStatus({ tone: 'ok', text: `Selected ${walletLabel(wallet)} (${wallet.address}): Send, Balances and the other pages act on it now.` })
        }
        return
      }
      setStatus(undefined)
      switch (input) {
        case 'n':
          return setMode('create')
        case 'i':
          return setMode('import')
        case 's':
          return setMode('shamir-open')
        case 'v':
          return needsWallet('receive')
        case 'a':
          return needsWallet('add-account', (w) =>
            canAddAccounts(w)
              ? undefined
              : app.session
                ? "A session wallet's accounts aren't saved"
                : 'A private key has exactly one account. Accounts come from a secret phrase.',
          )
        case 'h':
          return needsWallet('hidden', (w) => (canOpenHiddenWallet(w) ? undefined : 'A hidden wallet opens from a saved secret phrase'))
        case 'r':
          return needsWallet('reveal', (w) => (isShamirWallet(w) ? "A Shamir wallet's backup is its shares" : undefined))
        case 'x':
          return needsWallet('delete', () => (app.session ? "A session wallet isn't saved: press c to close it" : undefined))
        case 'e': {
          if (!app.stored || app.session) return setStatus({ tone: 'error', text: 'Select a saved wallet to export' })
          const file = resolve(exportFileName(app.stored))
          await writeFile(file, `${JSON.stringify(app.stored, null, 2)}\n`, { mode: 0o600 })
          return setStatus({ tone: 'ok', text: `Wrote ${file}, encrypted with the wallet password. Keep it with your backups: i (import) brings it back, with the password.` })
        }
        case 'E': {
          if (!app.wallets.length) return setStatus({ tone: 'error', text: 'No wallets to export' })
          const file = resolve(EXPORT_ALL_FILE_NAME)
          await writeFile(file, `${JSON.stringify(app.wallets, null, 2)}\n`, { mode: 0o600 })
          return setStatus({ tone: 'ok', text: `Wrote ${app.wallets.length} wallets to ${file}, each encrypted with its password. Keep it with your backups: i (import) brings them back.` })
        }
        case 'm': {
          const { upgraded } = await migrateWallets()
          app.refresh()
          return setStatus({ tone: 'ok', text: upgraded ? `Upgraded ${upgraded} wallets. No keys changed.` : 'Nothing to upgrade' })
        }
        case '[':
        case ']': {
          // A Shamir wallet's accounts can be switched for the session; they aren't saved.
          const session = app.session
          if (!session || !isShamirWallet(session)) return
          const index = (walletAccountIndex(session) ?? 0) + (input === ']' ? 1 : -1)
          if (index < 0) return
          return app.openSession(shamirWalletAccount(session, index))
        }
        case 'c':
          if (app.session) {
            app.openSession(null)
            setStatus({ tone: 'ok', text: 'Closed. Its secrets are forgotten.' })
          }
          return
      }
    },
    { isActive: active && mode === 'list' },
  )

  const cancel = () => setMode('list')

  if (mode === 'create') return <CreateWallet onDone={done} onCancel={cancel} onShamir={() => setMode('shamir-create')} />
  if (mode === 'shamir-create') return <ShamirCreate onDone={() => done()} />
  if (mode === 'import') return <ImportWallet onDone={done} onCancel={cancel} />
  if (mode === 'shamir-open') {
    return (
      <ShamirOpen
        onOpen={(wallet) => {
          app.openSession(wallet)
          done(`Opened ${walletLabel(wallet)} for this session`)
        }}
        onCancel={cancel}
      />
    )
  }
  if (target && mode === 'receive') return <Receive wallet={target} onClose={cancel} />
  if (target && mode === 'add-account') {
    if (browser) {
      return (
        <AccountExplorer
          browser={browser}
          chain={app.chain}
          offline={app.offline}
          onSaved={() => app.refresh()}
          onClose={() => {
            browser.close()
            setBrowser(undefined)
            done()
          }}
        />
      )
    }
    return (
      <WithPassword
        wallet={target}
        title={`More accounts of ${walletLabel(target)}`}
        note="Browse the phrase's accounts on any derivation path, with balances, and save the ones you pick."
        working={`Decrypting ${walletLabel(target)}…`}
        onCancel={cancel}
        run={async (password) => {
          setBrowser(await openAccounts(target, password))
          return ''
        }}
        onDone={() => {}}
      />
    )
  }
  if (target && mode === 'hidden') {
    return (
      <WithPassword
        wallet={target}
        title="Open a hidden wallet: the same phrase with a passphrase"
        working="Opening the hidden wallet…"
        note="Every passphrase opens a wallet, so a typo opens a different, empty one. Check the address before receiving funds. Nothing about it is saved."
        extra={[{ key: 'passphrase', label: 'Passphrase', kind: 'secret' }]}
        onCancel={cancel}
        run={async (password, values) => {
          const hidden = await withWalletErrors(() => openHiddenWallet(target, password, values.passphrase ?? ''))
          app.openSession(hidden)
          return `Opened ${walletLabel(hidden)} ${hidden.address} for this session`
        }}
        onDone={done}
      />
    )
  }
  if (target && mode === 'reveal') return <Reveal wallet={target} onClose={cancel} />
  if (target && mode === 'delete') {
    return (
      <WithPassword
        wallet={target}
        title={`Delete ${walletLabel(target)} (${target.address})?`}
        note="Without a backup it can't be restored. Other accounts of the same phrase stay."
        submitLabel="Delete"
        working="Deleting…"
        alwaysAsk={!isPasskeyWallet(target)}
        onCancel={cancel}
        run={async (password) => {
          await deleteWallet(target, password)
          return `Deleted ${walletLabel(target)}`
        }}
        onDone={done}
      />
    )
  }

  const items = app.wallets.map((w) => {
    const selected = app.stored?.id === w.id && !app.session
    return {
      key: w.id,
      node: (
        <Box flexDirection="column">
          <Text bold={selected}>
            {walletLabel(w)}
            {selected ? <Text color="green"> ✓</Text> : null}
            {isPasskeyWallet(w) ? <Text dimColor> · passkey (web only)</Text> : null}
          </Text>
          {/* Always the full address: truncated addresses invite address poisoning. */}
          <Text dimColor>{w.address}</Text>
        </Box>
      ),
    }
  })

  return (
    <Box flexDirection="column" gap={1}>
      {outdated > 0 && (
        <Text color="yellow">
          {outdated} {outdated === 1 ? 'wallet was' : 'wallets were'} saved by an older app. m upgrades them; no keys change.
        </Text>
      )}
      {newer > 0 && <Text color="yellow">{newer} {newer === 1 ? 'wallet is' : 'wallets are'} from a newer app: update ethnym to use them.</Text>}
      {app.session && (
        <Box flexDirection="column">
          <Text color="magenta">
            {sessionWalletKind(app.session)} open for this session: {walletLabel(app.session)}
          </Text>
          <Text color="magenta">{app.session.address}</Text>
          <Text dimColor>Nothing about it is saved. c closes it.</Text>
        </Box>
      )}
      <ScrollList
        items={items}
        index={cursor}
        height={6}
        active={active}
        empty={<Text dimColor>No wallets yet. n creates one, i imports one.</Text>}
      />
      {target && !app.session && walletAccounts(target, app.wallets).length > 1 && (
        <Text dimColor>{walletAccounts(target, app.wallets).length} accounts share this phrase.</Text>
      )}
      {status && <Text color={toneColor[status.tone]}>{status.text}</Text>}
    </Box>
  )
}

/**
 * Asks for a wallet's password, unless it's known (ETHNYM_PASSWORD or a linked
 * SSH key) or not needed, plus any other fields, then runs the action.
 */
function WithPassword({
  wallet,
  title,
  note,
  extra = [],
  submitLabel = 'Continue',
  alwaysAsk = false,
  working,
  run,
  onDone,
  onCancel,
}: {
  wallet: Wallet
  title: string
  note?: string
  extra?: { key: string; label: string; kind: 'secret' | 'text' }[]
  submitLabel?: string
  /** Ask even when the password is known, to confirm something destructive. */
  alwaysAsk?: boolean
  /** The loader's first message. */
  working: string
  run: (password: string, values: FormValues) => Promise<string>
  onDone: (message: string) => void
  onCancel: () => void
}) {
  const { fail } = useAppState()
  const [known, setKnown] = useState<string | undefined | null>(null)
  const [touchId, setTouchId] = useState(false)
  const [busy, setBusy] = useState<string>()
  const [error, setError] = useState<string>()
  useEffect(() => {
    knownPassword(wallet)
      .then((p) => setKnown(alwaysAsk ? undefined : p))
      .catch(fail)
    if (!alwaysAsk) hasTouchIdLink(wallet).then(setTouchId).catch(fail)
  }, [wallet, alwaysAsk, fail])
  if (known === null) return <Text dimColor>…</Text>
  const asks = needsPassword(wallet) && known === undefined
  const fields = [
    ...(asks
      ? [{ key: 'password', label: `Password for ${walletLabel(wallet)}${touchId ? BLANK_FOR_TOUCH_ID : ''}`, kind: 'secret' as const, optional: touchId }]
      : []),
    ...extra,
  ]

  const submit = async (values: FormValues) => {
    setError(undefined)
    try {
      onDone(
        await track(setBusy, working, async () =>
          run(asks ? await passwordFor(wallet, values.password, undefined) : (known ?? ''), values),
        ),
      )
    } catch (e) {
      setError(errorText(e))
      setBusy(undefined)
    }
  }

  return (
    <Box flexDirection="column" gap={1}>
      <Text bold>{title}</Text>
      {note && <Text dimColor>{note}</Text>}
      {fields.length ? (
        <Form key="fields" fields={fields} onSubmit={submit} onCancel={onCancel} busy={busy} error={error} submitLabel={submitLabel} />
      ) : (
        <Form key="go" fields={[{ key: 'go', label: 'Press enter to continue', kind: 'choice', options: [{ label: submitLabel, value: 'yes' }] }]} onSubmit={submit} onCancel={onCancel} busy={busy} error={error} />
      )}
    </Box>
  )
}

const KIND_OPTIONS = [
  { label: '12 words', value: '12-words' },
  { label: '24 words', value: '24-words' },
  { label: 'Private key', value: 'private-key' },
  { label: 'Shamir shares', value: 'shamir' },
]

/** The new wallet form's fields, for the kind and randomness chosen. */
const createFields = (v: FormValues) => {
  if (v.kind === 'shamir') return [{ key: 'kind', label: 'Kind', kind: 'choice' as const, options: KIND_OPTIONS }]
  const methods = [
    { label: 'System randomness', value: 'random' },
    { label: 'Six-sided dice', value: 'd6' },
    { label: '16-sided dice', value: 'd16' },
    ...(v.kind === 'private-key' ? [{ label: 'Vanity address', value: 'vanity' }] : []),
  ]
  const method = methods.some((m) => m.value === v.method) ? v.method : 'random'
  return [
    { key: 'name', label: 'Name', kind: 'text' as const, placeholder: 'Main' },
    { key: 'kind', label: 'Kind', kind: 'choice' as const, options: KIND_OPTIONS },
    { key: 'method', label: 'Randomness', kind: 'choice' as const, options: methods },
    ...(method === 'd6' || method === 'd16'
      ? [{ key: 'rolls', label: method === 'd6' ? 'Rolls (1-6; 50+ for 12 words, 99+ otherwise)' : 'Rolls (0-9, a-f; 32 for 12 words, 64 otherwise)', kind: 'text' as const }]
      : []),
    ...(method === 'vanity'
      ? [
          { key: 'prefix', label: 'Address starts with (hex)', kind: 'text' as const, optional: true },
          { key: 'suffix', label: 'Address ends with (hex)', kind: 'text' as const, optional: true },
        ]
      : []),
    { key: 'password', label: 'Password', kind: 'secret' as const },
    { key: 'confirm', label: 'Password again', kind: 'secret' as const },
  ]
}

function CreateWallet({ onDone, onCancel, onShamir }: { onDone: (m: string) => void; onCancel: () => void; onShamir: () => void }) {
  const [busy, setBusy] = useState<string>()
  const [error, setError] = useState<string>()
  const [result, setResult] = useState<{ text: string; warnings: string[]; steps?: string[] }>()
  const [showSteps, setShowSteps] = useState(false)
  const controller = useState(() => new AbortController())[0]
  const { active } = usePanel()

  useEffect(() => () => controller.abort(), [controller])
  useKeys(
    (input) => {
      if (!result) return
      if (input === 's' && result.steps) return setShowSteps((v) => !v)
      onDone(result.text)
    },
    { isActive: active && result !== undefined },
  )

  if (result) {
    return (
      <Box flexDirection="column" gap={1}>
        <Text color="green">{result.text}</Text>
        {result.steps && showSteps && (
          <Box flexDirection="column">
            <Text dimColor>Check it with a tool ethnym didn't write: Coldcard or SeedSigner for six-sided rolls, `printf %s ROLLS | shasum -a 256`, or Ian Coleman's BIP39 tool in Hex mode.</Text>
            {result.steps.map((step) => (
              <Text key={step}>{step}</Text>
            ))}
          </Box>
        )}
        {result.warnings.map((w) => (
          <Text key={w} color="yellow">
            {w}
          </Text>
        ))}
        <Text dimColor>
          Back it up: r reveals the secret, e exports the encrypted file.{result.steps ? ` s ${showSteps ? 'hides' : 'shows'} the steps (they include the secret).` : ''} Any other key to go on.
        </Text>
      </Box>
    )
  }

  const submit = async (v: FormValues) => {
    if (v.kind === 'shamir') return onShamir()
    if (v.password !== v.confirm) return setError("The passwords don't match")
    setError(undefined)
    try {
      const kind = v.kind as NewWalletKind
      let vanityKey: `0x${string}` | undefined
      let dice: { die: Die; rolls: string } | undefined
      if (v.method === 'vanity') {
        const pattern = { prefix: normalizeVanityPart(v.prefix ?? '', 'prefix'), suffix: normalizeVanityPart(v.suffix ?? '', 'suffix') }
        const problem = vanityError(pattern)
        if (problem) throw new WalletError('INVALID_INPUT', problem)
        const want = `0x${pattern.prefix}…${pattern.suffix}`
        setBusy(`Searching for an address like ${want}…`)
        vanityKey = await findVanityKey(pattern, {
          signal: controller.signal,
          onProgress: ({ tried, rate }) =>
            setBusy(`Searching for an address like ${want}: tried ${tried.toLocaleString()} keys, ${Math.round(rate).toLocaleString()} a second…`),
        })
      } else if (v.method === 'd6' || v.method === 'd16') {
        dice = { die: v.method, rolls: normalizeRolls(v.rolls ?? '', v.method) }
      }
      const created = await track(setBusy, 'Creating the wallet…', () =>
        createPasswordWallet({ kind, name: v.name ?? '', password: v.password ?? '', dice, vanityKey }),
      )
      const steps = dice
        ? [
            `Rolls: ${formatRolls(dice.rolls)}`,
            ...(dice.die === 'd6' ? [`SHA-256: ${kind === '12-words' ? diceHash(dice.rolls).slice(0, 34) : diceHash(dice.rolls)}${kind === '12-words' ? ' (first 16 bytes)' : ''}`] : []),
            `Secret: ${secretToString(diceToWalletSecret(dice.rolls, dice.die, kind))}`,
            `Address: ${created.address}`,
          ]
        : undefined
      setResult({ text: `Created ${created.label}: ${created.address}`, warnings: dice ? rollWarnings(dice.rolls, dice.die) : [], steps })
    } catch (e) {
      setError(errorText(e))
      setBusy(undefined)
    }
  }

  return (
    <Box flexDirection="column" gap={1}>
      <Text bold>New wallet</Text>
      <Form fields={createFields} initial={{ kind: '12-words', method: 'random' }} onSubmit={submit} onCancel={onCancel} busy={busy} error={error} submitLabel="Create" />
    </Box>
  )
}

/** The import form's fields: from a file, or from a secret. */
const importFields = (v: FormValues) =>
  v.from === 'file'
    ? [
        { key: 'from', label: 'Import', kind: 'choice' as const, options: FROM },
        { key: 'path', label: 'Keystore or export file (.json)', kind: 'text' as const },
        { key: 'name', label: 'Name (for a keystore from another wallet)', kind: 'text' as const, optional: true },
        { key: 'password', label: "Its password (for a keystore from another wallet)", kind: 'secret' as const, optional: true },
      ]
    : [
        { key: 'from', label: 'Import', kind: 'choice' as const, options: FROM },
        { key: 'name', label: 'Name', kind: 'text' as const },
        { key: 'secret', label: 'Secret phrase or private key', kind: 'secret' as const },
        { key: 'password', label: 'New password', kind: 'secret' as const },
        { key: 'confirm', label: 'Password again', kind: 'secret' as const },
      ]

function ImportWallet({ onDone, onCancel }: { onDone: (m: string) => void; onCancel: () => void }) {
  const [busy, setBusy] = useState<string>()
  const [error, setError] = useState<string>()

  const submit = async (v: FormValues) => {
    setError(undefined)
    try {
      if (v.from === 'file') {
        setBusy('Reading the file…')
        const json: unknown = JSON.parse(await Bun.file((v.path ?? '').trim()).text())
        const result = await track(setBusy, 'Importing…', () => importKeystores(json, { name: v.name || undefined, password: async () => v.password ?? '' }))
        const skipped = result.skipped.length ? `, ${result.skipped.length} already here` : ''
        return onDone(`Imported ${result.imported.map((w) => w.label).join(', ') || 'nothing'}${skipped}`)
      }
      if (v.password !== v.confirm) return setError("The passwords don't match")
      const imported = await track(setBusy, 'Checking the secret…', () =>
        importSecretWallet({ secret: v.secret ?? '', name: v.name ?? '', password: v.password ?? '' }),
      )
      onDone(`Imported ${imported.label}: ${imported.address}`)
    } catch (e) {
      setError(e instanceof SyntaxError || (e as NodeJS.ErrnoException).code === 'ENOENT' ? "Can't read that file as JSON" : errorText(e))
      setBusy(undefined)
    }
  }

  return (
    <Box flexDirection="column" gap={1}>
      <Text bold>Import a wallet</Text>
      <Form fields={importFields} initial={{ from: 'secret' }} onSubmit={submit} onCancel={onCancel} busy={busy} error={error} submitLabel="Import" />
    </Box>
  )
}

const FROM = [
  { label: 'Phrase or key', value: 'secret' },
  { label: 'Keystore file', value: 'file' },
]

function Receive({ wallet, onClose }: { wallet: Wallet; onClose: () => void }) {
  const { active } = usePanel()
  useKeys(() => onClose(), { isActive: active })
  return (
    <Box flexDirection="column" gap={1}>
      <Text bold>Receive to {walletLabel(wallet)}</Text>
      <Box flexDirection="column">
        {qrRows(wallet.address).map((row, i) => (
          // biome-ignore lint/suspicious/noArrayIndexKey: rows are fixed
          <Text key={i} color="black" backgroundColor="white">
            {row}
          </Text>
        ))}
      </Box>
      <Text>{wallet.address}</Text>
      {hasPassphrase(wallet) && <Text color="yellow">A hidden wallet: check you opened it with the right passphrase.</Text>}
      <Text dimColor>Any key to go back.</Text>
    </Box>
  )
}

function Reveal({ wallet, onClose }: { wallet: Wallet; onClose: () => void }) {
  const [secret, setSecret] = useState<string>()
  const { active } = usePanel()
  useKeys(() => onClose(), { isActive: active && secret !== undefined })
  if (secret) {
    return (
      <Box flexDirection="column" gap={1}>
        <Text color="yellow">Anyone who sees this controls the wallet. Write it down offline.</Text>
        <Text>{secret}</Text>
        {hasPassphrase(wallet) && <Text dimColor>The passphrase isn't part of it.</Text>}
        <Text dimColor>Any key hides it.</Text>
      </Box>
    )
  }
  return (
    <WithPassword
      wallet={wallet}
      title={`Reveal the secret of ${walletLabel(wallet)}`}
      submitLabel="Reveal"
      working="Decrypting…"
      alwaysAsk={needsPassword(wallet)}
      onCancel={onClose}
      run={async (password) => {
        setSecret(await revealSecret(wallet, password))
        return ''
      }}
      onDone={() => {}}
    />
  )
}
