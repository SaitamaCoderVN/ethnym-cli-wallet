import { writeFile } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { mkdir } from 'node:fs/promises'
import { diceHash, diceToWalletSecret, formatRolls, normalizeRolls, rollsError, rollWarnings, type Die } from '@/lib/dice-wallet'
import { canAddAccounts, canOpenHiddenWallet, type NewWalletKind, openHiddenWallet, secretToString } from '@/lib/ethnym-wallet'
import { shareFileName, shareText, shareTitle, extractShares } from '@/lib/shamir-share-text'
import { createShamirBackup, openShamirWallet, shamirWalletAccount } from '@/lib/shamir-wallet'
import { passphraseError, shareProgress } from '@/lib/slip39'
import { normalizeVanityPart, vanityError } from '@/lib/vanity-address'
import { findVanityKey } from '@/lib/vanity-search'
import {
  DERIVATION_SCHEMES,
  derivationTemplate,
  isPasskeyWallet,
  isShamirWallet,
  needsPassword,
  pathLabel,
  sessionWalletKind,
  templatePath,
  walletAccountIndex,
  walletLabel,
  walletRecordStatus,
} from '@/lib/wallet-meta'
import type { Wallet } from '@/types/wallet'
import { type AccountActivity, accountActivity, openAccounts, parseTemplate, SCHEME_IDS, templateName } from '../lib/accounts'
import { WalletError } from '../lib/errors'
import { report } from '../lib/progress'
import { qrForTerminal } from '../lib/qr-text'
import { describeScheme, SCHEME_PRESETS, toSlip39 } from '../lib/shamir-scheme'
import {
  createPasswordWallet,
  deleteWallet,
  deselectWallet,
  EXPORT_ALL_FILE_NAME,
  exportFileName,
  importKeystores,
  importSecretWallet,
  migrateWallets,
  revealSecret,
  selectWallet,
  withWalletErrors,
} from '../lib/wallets'
import type { MenuState } from '.'
import { ask, askFile, askSecret, Back, choose, chooseMany, newPassword, p, run, showPrivately, walletPassword, yes } from './kit'

type Choice =
  | 'switch'
  | 'create'
  | 'import'
  | 'account'
  | 'hidden'
  | 'shamir'
  | 'next'
  | 'previous'
  | 'close'
  | 'export'
  | 'reveal'
  | 'delete'
  | 'migrate'
  | 'logout'

export async function walletsMenu(state: MenuState) {
  const { active, session } = state
  const outdated = state.wallets.filter((w) => walletRecordStatus(w) === 'outdated').length
  const shamir = session && isShamirWallet(session)
  const choice = await choose<Choice>('Wallets', [
    ...(state.wallets.length ? [{ value: 'switch' as const, label: 'Switch wallet…', hint: `${state.wallets.length} saved` }] : []),
    { value: 'create', label: 'Create a wallet…', hint: 'phrase, key, dice, vanity or Shamir shares' },
    { value: 'import', label: 'Import a wallet…', hint: 'phrase, key or keystore file' },
    ...(active && canAddAccounts(active)
      ? [{ value: 'account' as const, label: 'More accounts from this phrase…', hint: 'any derivation path, with balances' }]
      : []),
    ...(active && canOpenHiddenWallet(active) ? [{ value: 'hidden' as const, label: 'Open a hidden wallet…', hint: 'phrase + passphrase' }] : []),
    { value: 'shamir', label: 'Open with Shamir shares…' },
    ...(shamir
      ? [
          { value: 'next' as const, label: 'Next account of the Shamir wallet' },
          ...((walletAccountIndex(session) ?? 0) > 0 ? [{ value: 'previous' as const, label: 'Previous account' }] : []),
        ]
      : []),
    ...(session ? [{ value: 'close' as const, label: `Close the ${sessionWalletKind(session).toLowerCase()}`, hint: 'forgets it' }] : []),
    ...(state.wallets.length ? [{ value: 'export' as const, label: 'Export…', hint: 'the -DO_NOT_DELETE.json files' }] : []),
    ...(active && !isShamirWallet(active) ? [{ value: 'reveal' as const, label: 'Reveal the secret…' }] : []),
    ...(state.stored && !session ? [{ value: 'delete' as const, label: `Delete ${walletLabel(state.stored)}…` }] : []),
    ...(outdated ? [{ value: 'migrate' as const, label: `Upgrade ${outdated} older wallets`, hint: 'no keys change' }] : []),
    ...(active ? [{ value: 'logout' as const, label: 'Log out', hint: 'deselect; wallets stay saved' }] : []),
  ])

  switch (choice) {
    case 'switch': {
      const id = await choose(
        'Use which wallet?',
        state.wallets.map((w) => ({ value: w.id, label: `${walletLabel(w)}${isPasskeyWallet(w) ? ' (passkey, web only)' : ''}`, hint: w.address })),
        state.stored?.id,
      )
      state.openSession(null)
      const picked = await selectWallet(id)
      return p.log.success(`Selected ${picked.label} (${picked.address}): Balances, Send and the other menus act on it now.`)
    }
    case 'create':
      return create()
    case 'import':
      return importWallet()
    case 'account':
      return accountsMenu(active!, state)
    case 'hidden': {
      const wallet = active!
      p.log.info('Every passphrase opens a wallet, so a typo opens a different, empty one. Nothing about it is saved.')
      const password = needsPassword(wallet) ? await walletPassword(wallet) : ''
      const passphrase = await askSecret('Passphrase')
      const hidden = await run('Opening the hidden wallet…', () => withWalletErrors(() => openHiddenWallet(wallet, password, passphrase)))
      state.openSession(hidden)
      return p.log.success(`Opened ${walletLabel(hidden)} for this session: ${hidden.address}`)
    }
    case 'shamir':
      return openShares(state)
    case 'next':
    case 'previous': {
      const wallet = session!
      const index = (walletAccountIndex(wallet) ?? 0) + (choice === 'next' ? 1 : -1)
      const moved = shamirWalletAccount(wallet as Parameters<typeof shamirWalletAccount>[0], index)
      state.openSession(moved)
      return p.log.success(`Now on ${walletLabel(moved)}, at ${moved.address}. Like the shares it came from, it is open for this session only.`)
    }
    case 'close':
      state.openSession(null)
      return p.log.success('Closed. Its secrets are forgotten.')
    case 'export': {
      const all = state.wallets.length > 1 && (await choose('Export', [
        { value: false, label: `Only ${state.stored ? walletLabel(state.stored) : 'the selected wallet'}` },
        { value: true, label: `All ${state.wallets.length} wallets, in one file` },
      ]))
      const record = all ? state.wallets : state.stored
      if (!record) throw new WalletError('NO_WALLET_SELECTED', 'Select a saved wallet to export')
      const file = resolve(all ? EXPORT_ALL_FILE_NAME : exportFileName(state.stored!))
      await writeFile(file, `${JSON.stringify(record, null, 2)}\n`, { mode: 0o600 })
      return p.log.success(`Wrote ${file}, encrypted with ${all ? "each wallet's" : 'the wallet'} password. Keep it with your backups: Wallets → Import brings it back, with the password.`)
    }
    case 'reveal': {
      const wallet = active!
      const password = needsPassword(wallet) ? await walletPassword(wallet, { always: true }) : ''
      const secret = await run('Decrypting…', () => revealSecret(wallet, password), () => 'Decrypted')
      return showPrivately(`${walletLabel(wallet)}: anyone who sees this controls the wallet`, [secret])
    }
    case 'delete': {
      const wallet = state.stored!
      if (!(await yes(`Delete ${walletLabel(wallet)} (${wallet.address})? Without a backup it can't be restored.`, false))) return
      const password = isPasskeyWallet(wallet) ? '' : await walletPassword(wallet, { always: true })
      await run('Deleting…', () => deleteWallet(wallet, password), () => 'Deleted')
      return p.log.success(`Deleted ${walletLabel(wallet)} (${wallet.address}) from this device. Its secret phrase or private key, or an export, brings it back.`)
    }
    case 'migrate': {
      const { upgraded } = await migrateWallets()
      return p.log.success(`Upgraded ${upgraded} wallets. No keys changed.`)
    }
    case 'logout':
      state.openSession(null)
      await deselectWallet()
      return p.log.success('Logged out. Your wallets are still saved.')
  }
}

async function create() {
  const kind = await choose<NewWalletKind | 'shamir'>('What kind of wallet?', [
    { value: '12-words', label: '12-word secret phrase' },
    { value: '24-words', label: '24-word secret phrase' },
    { value: 'private-key', label: 'Private key' },
    { value: 'shamir', label: 'Shamir shares (SLIP-39)', hint: 'the shares are the wallet; nothing is saved' },
  ])
  if (kind === 'shamir') return createShares()
  const method = await choose<'random' | Die | 'vanity'>('Randomness', [
    { value: 'random', label: "The system's randomness" },
    { value: 'd6', label: 'Six-sided dice', hint: kind === '12-words' ? '50+ rolls' : '99+ rolls' },
    { value: 'd16', label: '16-sided (hex) dice', hint: kind === '12-words' ? '32 rolls' : '64 rolls' },
    ...(kind === 'private-key' ? [{ value: 'vanity' as const, label: 'Vanity address', hint: 'pick how it starts or ends' }] : []),
  ])
  const name = await ask('Name', { placeholder: 'Main' })
  let dice: { die: Die; rolls: string } | undefined
  let vanity: { prefix: string; suffix: string } | undefined
  if (method === 'd6' || method === 'd16') {
    const rolls = normalizeRolls(
      await ask(method === 'd6' ? 'Rolls (1-6)' : 'Rolls (0-9, a-f)', { validate: (v) => rollsError(normalizeRolls(v, method), method, kind) }),
      method,
    )
    for (const warning of rollWarnings(rolls, method)) p.log.warn(warning)
    dice = { die: method, rolls }
  } else if (method === 'vanity') {
    const prefix = normalizeVanityPart(await ask('Address starts with (hex)', { optional: true }), 'prefix')
    const suffix = normalizeVanityPart(await ask('Address ends with (hex)', { optional: true }), 'suffix')
    const problem = vanityError({ prefix, suffix })
    if (problem) throw new WalletError('INVALID_INPUT', problem)
    vanity = { prefix, suffix }
  }
  const password = await newPassword(name)
  const created = await run('Creating the wallet…', async () => {
    let vanityKey: `0x${string}` | undefined
    if (vanity) {
      const want = `0x${vanity.prefix}…${vanity.suffix}`
      report(`Searching for an address like ${want}…`)
      vanityKey = await findVanityKey(vanity, {
        onProgress: ({ tried, rate }) => report(`Searching for an address like ${want}: tried ${tried.toLocaleString()} keys, ${Math.round(rate).toLocaleString()} a second…`),
      })
    }
    return createPasswordWallet({ kind, name, password, dice, vanityKey })
  }, (c) => `Created ${c.label}: ${c.address}`)
  if (dice && (await yes('Show the steps, to check them with another tool? They include the secret.', false))) {
    await showPrivately('Check with Coldcard, SeedSigner, `shasum -a 256` or Ian Coleman\'s BIP39 tool (Hex mode)', [
      `Rolls: ${formatRolls(dice.rolls)}`,
      ...(dice.die === 'd6' ? [`SHA-256: ${diceHash(dice.rolls)}${kind === '12-words' ? ' (the first 16 bytes are used)' : ''}`] : []),
      `Secret: ${secretToString(diceToWalletSecret(dice.rolls, dice.die, kind))}`,
      `Address: ${created.address}`,
    ])
  }
  p.log.info('Back it up: Wallets → Reveal the secret, or Export.')
}

async function createShares() {
  const preset = await choose('How should it split?', SCHEME_PRESETS.map((s) => ({ value: s.label, label: s.label, hint: describeScheme(s.scheme) })))
  const scheme = SCHEME_PRESETS.find((s) => s.label === preset)!.scheme
  const strength = await choose<128 | 256>('Share length', [
    { value: 128, label: '20 words' },
    { value: 256, label: '33 words' },
  ])
  const name = await ask('Name printed on the shares', { optional: true })
  const backup = await run('Making a new secret and splitting it into shares…', () => createShamirBackup(strength, toSlip39(scheme)), (b) => `Shamir wallet ${b.address}`)
  const shares = backup.groups.flatMap((words, groupIndex) =>
    words.map((w, memberIndex) => {
      const group = scheme.groups[groupIndex]!
      return {
        words: w,
        label: {
          name,
          groupIndex,
          groupCount: scheme.groups.length,
          groupName: group.name,
          groupThreshold: scheme.groupThreshold,
          memberIndex,
          memberCount: group.count,
          memberThreshold: group.threshold,
        },
      }
    }),
  )
  const how = await choose('How do you want the shares?', [
    { value: 'files', label: 'As .txt files', hint: 'one per share, in a new folder' },
    { value: 'screen', label: 'On screen, one at a time', hint: 'words and QR code, to write down' },
  ])
  if (how === 'files') {
    const dir = resolve(`${name.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '') || 'shamir'}-shares`)
    await mkdir(dir, { recursive: true, mode: 0o700 })
    for (const share of shares) await writeFile(join(dir, shareFileName(share.label)), shareText(share.words, share.label), { mode: 0o600 })
    return p.log.success(`Wrote ${shares.length} shares to ${dir}. Hand them out, then delete the folder.`)
  }
  for (const share of shares) {
    await showPrivately(`${shareTitle(share.label)} (${describeScheme(scheme)})`, [share.words, '', qrForTerminal(share.words)])
  }
  p.log.success(`Shown all ${shares.length} shares. Nothing was saved: they are the wallet.`)
}

async function importWallet() {
  const from = await choose('Import', [
    { value: 'secret', label: 'A secret phrase or private key' },
    { value: 'file', label: 'A keystore or export file', hint: 'from ethnym, the web wallet or another wallet' },
  ])
  if (from === 'file') {
    const path = await askFile('Keystore file (.json)')
    let json: unknown
    try {
      json = JSON.parse(await Bun.file(path).text())
    } catch {
      throw new WalletError('INVALID_INPUT', "Can't read that file as JSON")
    }
    const plain = !Array.isArray(json) && json && typeof json === 'object' && !('meta' in json)
    const name = plain ? await ask('Name for it') : undefined
    const password = plain ? await askSecret("Its password (from the wallet it came from)") : ''
    const result = await run('Importing…', () => importKeystores(json, { name, password: async () => password }))
    return p.log.success(
      `Imported ${result.imported.map((w) => w.label).join(', ') || 'nothing'}${result.skipped.length ? `; ${result.skipped.length} already here` : ''}`,
    )
  }
  const secret = await askSecret('Secret phrase or private key')
  const name = await ask('Name', { placeholder: 'Main' })
  const password = await newPassword(name)
  const imported = await run('Checking the secret…', () => importSecretWallet({ secret, name, password }))
  p.log.success(`Imported ${imported.label}: ${imported.address}`)
}

async function openShares(state: MenuState) {
  p.log.info('For this session only: nothing is saved, and closing it forgets it.')
  let shares: string[] = []
  for (;;) {
    let progress: ReturnType<typeof shareProgress>
    try {
      progress = shareProgress(shares)
    } catch (error) {
      throw new WalletError('INVALID_INPUT', (error as Error).message)
    }
    if (progress.ready) {
      const passphrase = await askSecret('Passphrase (blank for none; each one opens a different hidden wallet)', { optional: true })
      const problem = passphrase ? passphraseError(passphrase) : undefined
      if (problem) throw new WalletError('INVALID_INPUT', problem)
      const opened = await run('Combining the shares…', () => openShamirWallet(progress.selection, passphrase, 'Shamir wallet'))
      state.openSession(opened)
      return p.log.success(`Opened ${walletLabel(opened)} for this session: ${opened.address}`)
    }
    const needed = progress.groups.length ? ` (${progress.groups.map((g) => `group ${g.index + 1}: ${g.have} of ${g.threshold}`).join(', ')})` : ''
    const text = await askSecret(`Share ${shares.length + 1}${needed}`)
    const found = extractShares(text)
    if (!found.shares.length) {
      p.log.warn(found.errors[0] ?? "That isn't a share")
      continue
    }
    shares = [...new Set([...shares, ...found.shares])]
  }
}

export { Back }

const PAGE = 10

/**
 * Spawning more wallets from a phrase: pages of its accounts on a derivation
 * path, with balances and transaction counts, and the ones picked saved.
 */
async function accountsMenu(wallet: Wallet, state: MenuState) {
  const password = needsPassword(wallet) ? await walletPassword(wallet) : ''
  const browser = await run(`Decrypting ${walletLabel(wallet)}…`, () => openAccounts(wallet, password), () => `Opened ${walletLabel(wallet)}`)
  try {
    let template = DERIVATION_SCHEMES.standard.template
    let start = 0
    for (;;) {
      const single = !template.includes('{n}')
      const rows = await browser.page(template, start, PAGE)
      let activity: AccountActivity[] = []
      if (!state.offline) {
        activity = await run(`Reading balances on ${state.chain}…`, () => accountActivity(rows.map((r) => r.address), state.chain), () => `Balances on ${state.chain}`).catch(
          () => [],
        )
      }
      p.note(
        rows
          .map((row, i) => {
            const found = activity[i]
            const money = found ? `  ${found.balance} ${found.symbol} · ${found.transactions} sent` : ''
            return `${row.saved ? '✓' : '○'} ${(pathLabel(row.path) || 'Account 1').padEnd(single ? 0 : 16)} ${row.address}${money}${row.saved ? (row.saved === row.label ? '  (saved)' : `  (saved as ${row.saved})`) : ''}`
          })
          .join('\n'),
        `${templateName(template)} · ${template}${single ? '' : ` · accounts ${start + 1}-${start + rows.length}`}`,
      )
      const free = rows.filter((row) => !row.saved)
      const action = await choose<'save' | 'next' | 'previous' | 'goto' | 'path' | 'done'>('More accounts', [
        ...(free.length ? [{ value: 'save' as const, label: 'Save accounts from this page…' }] : []),
        ...(single ? [] : [{ value: 'next' as const, label: `Next ${PAGE}` }]),
        ...(!single && start > 0 ? [{ value: 'previous' as const, label: `Previous ${PAGE}` }] : []),
        ...(single ? [] : [{ value: 'goto' as const, label: 'Go to an account number…' }]),
        { value: 'path', label: 'Change the derivation path…', hint: templateName(template) },
        { value: 'done', label: 'Done' },
      ])
      if (action === 'done') return
      if (action === 'next') start += PAGE
      if (action === 'previous') start = Math.max(0, start - PAGE)
      if (action === 'goto') {
        const number = Number.parseInt(await ask('Account number (1 is the first)', { validate: (v) => (/^[1-9][0-9]*$/.test(v.trim()) ? undefined : 'A whole number from 1') }), 10)
        templatePath(template, number - 1)
        start = number - 1
      }
      if (action === 'path') {
        const preset = await choose<string>('Derivation path', [
          ...SCHEME_IDS.map((id) => ({ value: DERIVATION_SCHEMES[id].template, label: DERIVATION_SCHEMES[id].name, hint: `${DERIVATION_SCHEMES[id].template} · ${DERIVATION_SCHEMES[id].usedBy}` })),
          { value: 'custom', label: 'Your own path…', hint: "with {n} for the account number" },
        ], template)
        template =
          preset === 'custom'
            ? parseTemplate(await ask("Path, with {n} where the account number goes", { initial: template, validate: (v) => (derivationTemplate(v) ? undefined : "Like m/44'/60'/1'/0/{n}") }))
            : preset
        start = 0
      }
      if (action === 'save') {
        const paths = await chooseMany(
          'Which accounts? (space picks, enter saves)',
          free.map((row) => ({ value: row.path, label: row.label, hint: row.address })),
        )
        if (!paths.length) continue
        const added = await run(`Saving ${paths.length === 1 ? 'the account' : `${paths.length} accounts`}…`, () => browser.save(paths), (a) => `Saved ${a.length}`)
        p.log.success(`${added.map((a) => `${a.label}: ${a.address}`).join('\n')}\n${added.at(-1)?.label} is selected.`)
      }
    }
  } finally {
    browser.close()
  }
}
