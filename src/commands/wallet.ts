import { readFile, stat, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { Cli, z } from 'incur'
import { type Die, normalizeRolls, rollWarnings, rollsError } from '@/lib/dice-wallet'
import type { NewWalletKind } from '@/lib/ethnym-wallet'
import { normalizeVanityPart, type VanityPattern, vanityError } from '@/lib/vanity-address'
import { findVanityKey } from '@/lib/vanity-search'
import { isPasskeyWallet, walletLabel } from '@/lib/wallet-meta'
import { accountActivity, openAccounts, parseTemplate, templateName, templatePaths } from '../lib/accounts'
import { chainNames, chains } from '../lib/chains'
import { WalletError } from '../lib/errors'
import { readInput } from '../lib/input'
import { readNewPassword, readPassword } from '../lib/password'
import { report } from '../lib/progress'
import { canPrompt } from '../lib/prompt'
import {
  createPasswordWallet,
  deleteWallet,
  deselectWallet,
  EXPORT_ALL_FILE_NAME,
  exportFileName,
  importKeystores,
  importSecretWallet,
  listWallets,
  loadState,
  loadWallets,
  migrateWallets,
  resolveWallet,
  revealSecret,
  selectedWallet,
  selectWallet,
  summarize,
  walletAccounts,
} from '../lib/wallets'
import { columns, count } from '../lib/explain'
import { explained, said, shellWord } from './explain'
import { chainFrom, chainOption, confirmOrYes, passwordFileOption, rpcOption, walletArg, walletSummarySchema } from './shared'

export const wallet = Cli.create('wallet', {
  description: 'Create, import, pick and back up wallets. Records are shared with the ETHnym web and mobile apps.',
})

const readOnly = { annotations: { readOnlyHint: true } } as const

type Summary = z.infer<typeof walletSummarySchema>

const KINDS: Record<string, string> = { 'secret-phrase': 'secret phrase', 'private-key': 'private key', passkey: 'passkey' }

/** A wallet's line in a list: the selected one marked, with its kind and anything to know about its record. */
function walletRow(w: Summary): string[] {
  const note =
    w.status === 'outdated'
      ? 'saved by an older app: `ethnym wallet migrate` upgrades it'
      : w.status === 'newer'
        ? 'from a newer ETHnym app'
        : w.unlock === 'passkey'
          ? 'unlocks in the web wallet only'
          : ''
  return [w.selected ? '*' : ' ', w.label, w.address, [KINDS[w.type] ?? w.type, note].filter(Boolean).join(', ')]
}

/** Wallets as lines, with a word on the * when one is selected. */
function walletRows(wallets: Summary[]): string {
  const marked = wallets.some((w) => w.selected) ? '\n* is the selected wallet, which commands use without --wallet.' : ''
  return `${columns(wallets.map(walletRow))}${marked}`
}

wallet.command('list', {
  description: 'List saved wallets, with full addresses',
  mcp: readOnly,
  output: z.object({ wallets: z.array(walletSummarySchema) }),
  run: explained(async () => {
    const wallets = await listWallets()
    if (!wallets.length) {
      return said(
        { wallets },
        {
          text: 'No wallets are saved on this device yet.',
          next: [
            { command: 'wallet create --name <name>', description: 'make a new one' },
            { command: 'wallet import --name <name>', description: 'bring in a secret phrase or private key' },
          ],
        },
      )
    }
    return said({ wallets }, `${count(wallets.length, 'wallet is', 'wallets are')} saved on this device:\n${walletRows(wallets)}`)
  }),
})

wallet.command('use', {
  description: 'Select the wallet that commands use by default',
  args: z.object({ wallet: z.string().describe('Wallet name ("Main · Account 2"), address or id') }),
  output: walletSummarySchema,
  run: explained(async ({ args }) => {
    const w = await selectWallet(args.wallet)
    return said(w, `Selected ${w.label} (${w.address}): commands use it when you give no --wallet.`)
  }),
})

wallet.command('deselect', {
  description: "Clear the selected wallet, like the web wallet's log out. Wallets stay saved.",
  output: z.object({ selected: z.null() }),
  run: explained(async () => {
    await deselectWallet()
    return said(
      { selected: null },
      'No wallet is selected now. The wallets stay saved: commands need --wallet until you pick one with `ethnym wallet use`.',
    )
  }),
})

wallet.command('create', {
  description: 'Create a password wallet: a new secret phrase or private key, encrypted on this device',
  options: z.object({
    name: z.string().describe('Wallet name'),
    kind: z.enum(['12-words', '24-words', 'private-key']).optional().describe('What to create (default: 12-words)'),
    dice: z
      .enum(['d6', 'd16'])
      .optional()
      .describe("Use dice rolls instead of the system's randomness: six-sided or 16-sided (hex). Rolls are typed at a prompt, or piped with --stdin"),
    stdin: z.boolean().optional().describe('Read the dice rolls from stdin instead of a prompt'),
    vanityPrefix: z.string().optional().describe('Hex characters the address should start with (private keys only)'),
    vanitySuffix: z.string().optional().describe('Hex characters the address should end with (private keys only)'),
    passwordFile: passwordFileOption,
  }),
  output: walletSummarySchema.extend({
    warnings: z.array(z.string()).describe('Signs the dice rolls were not random'),
  }),
  examples: [
    { options: { name: 'Main' }, description: 'A 12-word secret phrase' },
    { options: { name: 'Cold', kind: '24-words', dice: 'd6' }, description: '24 words from 99+ six-sided rolls' },
    { options: { name: 'Vanity', vanityPrefix: 'cafe' }, description: 'A private key whose address starts with 0xcafe' },
  ],
  run: explained(async ({ options }) => {
    const vanity: VanityPattern = {
      prefix: normalizeVanityPart(options.vanityPrefix ?? '', 'prefix'),
      suffix: normalizeVanityPart(options.vanitySuffix ?? '', 'suffix'),
    }
    const wantsVanity = Boolean(vanity.prefix || vanity.suffix)
    if (wantsVanity && options.kind && options.kind !== 'private-key') {
      throw new WalletError('INVALID_INPUT', 'Vanity addresses are private-key wallets', { hint: 'Drop --kind, or use --kind private-key.' })
    }
    if (wantsVanity && options.dice) throw new WalletError('INVALID_INPUT', 'Pick dice or a vanity address, not both')
    const kind: NewWalletKind = options.kind ?? (wantsVanity ? 'private-key' : '12-words')
    if (wantsVanity) {
      const error = vanityError(vanity)
      if (error) throw new WalletError('INVALID_INPUT', error)
    }

    let dice: { die: Die; rolls: string } | undefined
    let warnings: string[] = []
    if (options.dice) {
      const die = options.dice
      const rolls = normalizeRolls(
        await readInput({
          stdin: options.stdin,
          label: die === 'd6' ? 'Six-sided rolls (1-6): ' : 'Hex rolls (0-9, a-f): ',
          mask: false,
          hint: 'Pass --stdin and pipe the rolls, or run in a terminal to type them.',
        }),
        die,
      )
      const error = rollsError(rolls, die, kind)
      if (error) throw new WalletError('INVALID_INPUT', `Dice rolls: ${error}`)
      warnings = rollWarnings(rolls, die)
      dice = { die, rolls }
    }

    const password = await readNewPassword({ passwordFile: options.passwordFile }, options.name)
    const vanityKey = wantsVanity ? await searchVanity(vanity) : undefined
    const created = await createPasswordWallet({ kind, name: options.name, password, dice, vanityKey })
    const what = kind === 'private-key' ? 'a new private key' : `a new ${kind === '24-words' ? '24' : '12'}-word secret phrase`
    return said(
      { ...created, warnings },
      {
        text: [
          `Created ${created.label} from ${what}, encrypted on this device with your password${created.selected ? ', and selected it' : ''}.`,
          `Its address: ${created.address}`,
          ...warnings.map((w) => `Warning: ${w}`),
          `Write its ${kind === 'private-key' ? 'private key' : 'secret phrase'} down now and keep it offline: without it, losing this device or forgetting the password loses what the wallet holds.`,
        ].join('\n'),
        next: [{ command: `wallet reveal ${shellWord(created.label)}`, description: `show the ${kind === 'private-key' ? 'key' : 'phrase'}, to write it down` }],
      },
    )
  }),
})

/** Runs a vanity search, reporting how it's going. */
async function searchVanity(pattern: VanityPattern) {
  const want = `0x${pattern.prefix}…${pattern.suffix}`
  report(`Searching for an address like ${want}…`)
  return findVanityKey(pattern, {
    onProgress: ({ tried, rate }) =>
      report(`Searching for an address like ${want}: tried ${tried.toLocaleString()} keys, ${Math.round(rate).toLocaleString()} a second…`),
  })
}

const importOutput = z.object({
  imported: z.array(walletSummarySchema),
  skipped: z.array(z.object({ address: z.string(), reason: z.string() })).describe('Wallets already saved here'),
})

wallet.command('import', {
  description:
    'Import a secret phrase or private key (typed at a prompt, or piped with --stdin), or keystore files: wallet exports and v3 keystores from other wallets',
  options: z.object({
    name: z.string().optional().describe('Wallet name. Needed for a phrase, a key, or a keystore from another wallet'),
    keystore: z.string().optional().describe('Path to a keystore or wallet export (.json)'),
    stdin: z.boolean().optional().describe('Read the secret phrase or private key from stdin instead of a prompt'),
    passwordFile: passwordFileOption,
  }),
  output: importOutput,
  examples: [
    { options: { name: 'Main' }, description: 'Type or paste a secret phrase at the prompt' },
    { options: { keystore: 'Main-DO_NOT_DELETE.json' }, description: 'A file from the web wallet' },
  ],
  run: explained(async ({ options }) => {
    const result = await importWallets(options)
    const { imported, skipped } = result
    const skippedText = skipped.length
      ? `\nAlready saved here, so left as they were:\n${columns(skipped.map((k) => [k.address, k.reason]))}`
      : ''
    if (!imported.length) return said(result, `Nothing new was imported.${skippedText}`)
    const chosen = imported.find((w) => w.selected)
    return said(
      result,
      `Imported ${count(imported.length, 'wallet')}, encrypted on this device:\n${columns(imported.map((w) => [w.label, w.address]))}${
        chosen ? `\n${chosen.label} is selected: commands use it when you give no --wallet.` : ''
      }${skippedText}`,
    )
  }),
})

/** Imports what `wallet import`'s options name: keystore files, or a typed or piped secret. */
async function importWallets(options: { name?: string | undefined; keystore?: string | undefined; stdin?: boolean | undefined; passwordFile?: string | undefined }) {
    const source = { passwordFile: options.passwordFile }
    if (options.keystore) {
      let json: unknown
      try {
        json = JSON.parse(await readFile(options.keystore, 'utf8'))
      } catch {
        throw new WalletError('INVALID_INPUT', `${options.keystore} isn't a readable JSON file`)
      }
      return importKeystores(json, { name: options.name, password: () => readPassword(source, 'the keystore') })
    }
    if (!options.name) throw new WalletError('INVALID_INPUT', 'A new wallet needs a name: pass --name')
    const secret = await readInput({
      stdin: options.stdin,
      label: 'Secret phrase or private key: ',
      hint: 'Pipe it with --stdin, e.g. `ethnym wallet import --name Main --stdin < phrase.txt`, or run in a terminal.',
    })
    const password = await readNewPassword(source, options.name)
    return { imported: [await importSecretWallet({ secret, name: options.name, password })], skipped: [] }
}

wallet.command('accounts', {
  description: "List a phrase wallet's saved accounts",
  args: z.object({ wallet: walletArg }),
  mcp: readOnly,
  output: z.object({ accounts: z.array(walletSummarySchema) }),
  run: explained(async ({ args }) => {
    const { wallet: target } = await resolveWallet(args.wallet)
    const wallets = await loadWallets()
    const selected = selectedWallet(wallets, await loadState())
    const accounts = walletAccounts(target, wallets).map((w) => summarize(w, selected))
    const name = target.name ?? walletLabel(target)
    return said(
      { accounts },
      {
        text: `${count(accounts.length, 'account')} of ${name} ${accounts.length === 1 ? 'is' : 'are'} saved here:\n${walletRows(accounts)}`,
        next: [
          { command: `wallet add-account ${shellWord(walletLabel(target))}`, description: 'save the next one' },
          { command: `wallet derive ${shellWord(walletLabel(target))}`, description: 'browse the others, with balances' },
        ],
      },
    )
  }),
})

const pathOption = z
  .string()
  .optional()
  .describe(
    "Derivation path: standard (m/44'/60'/0'/0/{n}, MetaMask, Rabby, Trezor; the default), ledger-live (m/44'/60'/{n}'/0/0), ledger-legacy (m/44'/60'/0'/{n}), or your own with {n} for the account number",
  )

wallet.command('derive', {
  description:
    "Browse a secret phrase's accounts on a derivation path, with balances and transaction counts, to find the ones in use before saving them (`wallet add-account`)",
  args: z.object({ wallet: walletArg }),
  options: z.object({
    path: pathOption,
    from: z.number().int().min(0).default(0).describe('First account number, the {n}; 0 is the first'),
    count: z.number().int().min(1).max(100).default(10).describe('How many accounts to show'),
    balances: z.boolean().default(true).describe('Read balances and transaction counts. --no-balances stays off the network'),
    chain: chainOption,
    rpc: rpcOption,
    passwordFile: passwordFileOption,
  }),
  mcp: readOnly,
  output: z.object({
    path: z.string().describe('The template, with {n} for the account number'),
    scheme: z.string().describe('Standard, Ledger Live, Ledger legacy or Custom'),
    chain: z.enum(chainNames).nullable(),
    accounts: z.array(
      z.object({
        index: z.number().describe('The account number on the path, the {n}'),
        path: z.string(),
        address: z.string(),
        label: z.string().describe('What it is called once saved, e.g. "Main · Ledger Live 3"'),
        saved: z.string().nullable().describe('The label it is saved under on this device, or null'),
        balance: z.string().nullable().describe('In the native unit; null with --no-balances'),
        transactions: z.number().nullable().describe('Transactions sent from it; more than 0 means it has been used'),
      }),
    ),
  }),
  examples: [
    { options: { count: 20 }, description: 'The first 20 accounts on the standard path, with balances' },
    { options: { path: 'ledger-live' }, description: "Accounts as Ledger Live numbers them" },
    { options: { path: "m/44'/60'/1'/0/{n}", balances: false }, description: 'A path of your own, without network requests' },
  ],
  run: explained(async ({ args, options }) => {
    const { wallet: target } = await resolveWallet(args.wallet)
    const template = parseTemplate(options.path)
    const password = await readPassword(options, walletLabel(target), target)
    const browser = await openAccounts(target, password)
    try {
      const rows = await browser.page(template, options.from, options.count)
      const chain = options.balances ? await chainFrom(options.chain) : null
      const activity = chain ? await accountActivity(rows.map((r) => r.address), chain, options.rpc) : []
      const data = {
        path: template,
        scheme: templateName(template),
        chain,
        accounts: rows.map((row, i) => ({
          ...row,
          balance: activity[i]?.balance ?? null,
          transactions: activity[i]?.transactions ?? null,
        })),
      }
      const symbol = chain ? chains[chain].nativeCurrency.symbol : ''
      const lines = data.accounts.map((a) => [
        String(a.index),
        a.address,
        a.balance === null ? '' : `${a.balance} ${symbol}`,
        a.transactions === null ? '' : a.transactions ? `used (${count(a.transactions, 'transaction')})` : 'unused',
        a.saved ? `saved as ${a.saved}` : '',
      ])
      const where = chain ? `, with balances on ${chains[chain].name}` : ''
      return said(data, {
        text: `Accounts ${options.from} to ${options.from + rows.length - 1} of ${walletLabel(target)} on the ${data.scheme} path (${template}, {n} is the number on the left)${where}:\n${columns(lines)}`,
        next: [{ command: `wallet add-account ${shellWord(walletLabel(target))} --path ${shellWord(template)} --index <n>`, description: 'save one of them' }],
      })
    } finally {
      browser.close()
    }
  }),
})

wallet.command('add-account', {
  description:
    'Save more accounts of a secret phrase and select the last: the next one on the standard path by default, or picked by path and number',
  args: z.object({ wallet: walletArg }),
  options: z.object({
    path: pathOption,
    index: z.number().int().min(0).optional().describe('Account number on the path, the {n} (0 is the first). Default: the lowest one not saved yet'),
    count: z.number().int().min(1).max(100).default(1).describe('How many: from --index on, or the next ones not saved yet'),
    passwordFile: passwordFileOption,
  }),
  output: walletSummarySchema.extend({ added: z.array(walletSummarySchema).describe('Every account saved, in order; the last is selected') }),
  examples: [
    { description: 'The next account, as MetaMask would add it' },
    { options: { path: 'ledger-live', count: 3 }, description: 'The next three Ledger Live accounts' },
    { options: { index: 9 }, description: 'Account 10 on the standard path' },
  ],
  run: explained(async ({ args, options }) => {
    const { wallet: target } = await resolveWallet(args.wallet)
    const template = parseTemplate(options.path)
    const password = isPasskeyWallet(target) ? '' : await readPassword(options, walletLabel(target), target)
    const browser = await openAccounts(target, password)
    try {
      const paths =
        options.index === undefined
          ? (await browser.nextFree(template, options.count)).map((row) => row.path)
          : templatePaths(template, options.index, options.count)
      report(`Saving ${paths.length === 1 ? 'the account' : `${paths.length} accounts`}…`)
      const added = await browser.save(paths)
      const last = added[added.length - 1]
      if (!last) throw new WalletError('DUPLICATE', paths.length === 1 ? 'That account is already saved' : 'Those accounts are already saved')
      return said(
        { ...last, added },
        `Saved ${count(added.length, 'account')} of ${walletLabel(target)}:\n${columns(added.map((w) => [w.label, w.address, w.path ?? '']))}\n${last.label} is selected: commands use it when you give no --wallet.`,
      )
    } finally {
      browser.close()
    }
  }),
})

wallet.command('export', {
  description:
    'Export a wallet record (its encrypted keystore) or all of them, as the web wallet\'s "-DO_NOT_DELETE.json" files',
  args: z.object({ wallet: walletArg }),
  options: z.object({
    all: z.boolean().optional().describe('Every saved wallet, in one file'),
    out: z.string().optional().describe('File or folder to write. Without it, the record is the output (use --json)'),
  }),
  output: z.unknown().describe('Without --out, the record (an array of them with --all); with --out, { file, wallets }'),
  run: explained(async ({ args, options }) => {
    const wallets = options.all ? await loadWallets() : [(await resolveWallet(args.wallet)).wallet]
    const content = options.all ? wallets : wallets[0]
    const what = options.all ? count(wallets.length, 'wallet record') : `${walletLabel(wallets[0]!)}'s wallet record`
    if (!options.out) {
      return said<unknown>(content, {
        text: `${JSON.stringify(content, null, 2)}\n\nAbove is ${what}: ${options.all ? 'each keystore' : 'its keystore'}, encrypted with the wallet's password. With the password it restores the wallet in any ETHnym app.`,
        title: 'To save it in a file instead:',
        next: [{ command: `wallet export${options.all ? ' --all' : args.wallet ? ` ${shellWord(args.wallet)}` : ''} --out <file or folder>`, description: 'the web wallet\'s file name, in a folder' }],
      })
    }
    const isDir = await stat(options.out).then((s) => s.isDirectory(), () => false)
    const file = isDir ? join(options.out, options.all ? EXPORT_ALL_FILE_NAME : exportFileName(wallets[0]!)) : options.out
    await writeFile(file, `${JSON.stringify(content, null, 2)}\n`, { mode: 0o600 })
    return said<unknown>(
      { file, wallets: wallets.length },
      `Wrote ${what} to ${file}. ${options.all ? 'Each keystore is' : 'The keystore is'} encrypted with the wallet's password: with the password, \`ethnym wallet import --keystore ${shellWord(file)}\` or the web wallet restores ${options.all ? 'them' : 'it'}.`,
    )
  }),
})

wallet.command('reveal', {
  description: "Show a wallet's secret phrase or private key. Only at a terminal, never to agents",
  args: z.object({ wallet: walletArg }),
  options: z.object({ passwordFile: passwordFileOption }),
  // A secret must never reach an MCP client, approved or not.
  mcp: false,
  output: z.object({ label: z.string(), address: z.string(), secret: z.string() }),
  run: explained(async ({ args, options }) => {
    if (!canPrompt()) {
      throw new WalletError('TTY_REQUIRED', 'Secrets are only shown at a terminal', {
        hint: 'Run `ethnym wallet reveal` yourself, in a terminal.',
      })
    }
    const { wallet: target } = await resolveWallet(args.wallet)
    const password = isPasskeyWallet(target) ? '' : await readPassword(options, walletLabel(target))
    const revealed = { label: walletLabel(target), address: target.address, secret: await revealSecret(target, password) }
    const what = revealed.secret.includes(' ') ? 'secret phrase' : 'private key'
    return said(
      revealed,
      `${revealed.label}'s ${what}, for ${revealed.address}:\n\n  ${revealed.secret}\n\nAnyone who sees it controls everything the wallet holds. Write it down, keep it offline, and clear this screen when you are done.`,
    )
  }),
})

wallet.command('delete', {
  description: "Delete a saved wallet record after checking its password. Other accounts of the same phrase stay",
  args: z.object({ wallet: walletArg }),
  options: z.object({
    yes: z.boolean().optional().describe("Don't ask before deleting. Required without a terminal"),
    passwordFile: passwordFileOption,
  }),
  destructive: true,
  output: z.object({ deleted: walletSummarySchema }),
  run: explained(async ({ args, options }) => {
    const { wallet: target } = await resolveWallet(args.wallet)
    const label = walletLabel(target)
    await confirmOrYes(`Delete ${label} (${target.address})? Without a backup, it can't be restored.`, options.yes)
    // A passkey record is only a cache of the passkey, which can't be checked here.
    const password = isPasskeyWallet(target) ? '' : await readPassword(options, label)
    const summary = summarize(target)
    await deleteWallet(target, password)
    const others = summary.type === 'secret-phrase' ? ' Other saved accounts of its secret phrase stay.' : ''
    return said(
      { deleted: { ...summary, selected: false } },
      `Deleted ${label} (${target.address}) from this device.${others} Getting it back takes its secret, or an exported record and its password.`,
    )
  }),
})

wallet.command('migrate', {
  description: 'Upgrade wallet records saved by older ETHnym apps to the current format. No keys change',
  output: z.object({
    upgraded: z.number(),
    newer: z.number().describe('Records from a newer app, left as they are'),
  }),
  run: explained(async () => {
    const result = await migrateWallets()
    const newer = result.newer ? ` ${count(result.newer, 'record comes', 'records come')} from a newer ETHnym app, and stayed as ${result.newer === 1 ? 'it was' : 'they were'}.` : ''
    return said(
      result,
      result.upgraded
        ? `Upgraded ${count(result.upgraded, 'wallet record')} to the current format. No keys or addresses changed.${newer}`
        : `Every wallet record was already in the current format, so nothing changed.${newer}`,
    )
  }),
})
