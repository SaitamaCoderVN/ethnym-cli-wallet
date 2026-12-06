import { readFile, stat, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { Cli, z } from 'incur'
import { type Die, normalizeRolls, rollWarnings, rollsError } from '@/lib/dice-wallet'
import type { NewWalletKind } from '@/lib/ethnym-wallet'
import { normalizeVanityPart, type VanityPattern, vanityError } from '@/lib/vanity-address'
import { findVanityKey } from '@/lib/vanity-search'
import { isPasskeyWallet, walletLabel } from '@/lib/wallet-meta'
import { accountActivity, openAccounts, parseTemplate, templateName, templatePaths } from '../lib/accounts'
import { chainNames } from '../lib/chains'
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
import { chainFrom, chainOption, confirmOrYes, passwordFileOption, rpcOption, walletArg, walletSummarySchema } from './shared'

export const wallet = Cli.create('wallet', {
  description: 'Create, import, pick and back up wallets. Records are shared with the ETHnym web and mobile apps.',
})

const readOnly = { annotations: { readOnlyHint: true } } as const

wallet.command('list', {
  description: 'List saved wallets, with full addresses',
  mcp: readOnly,
  output: z.object({ wallets: z.array(walletSummarySchema) }),
  run: async () => ({ wallets: await listWallets() }),
})

wallet.command('use', {
  description: 'Select the wallet that commands use by default',
  args: z.object({ wallet: z.string().describe('Wallet name ("Main · Account 2"), address or id') }),
  output: walletSummarySchema,
  run: ({ args }) => selectWallet(args.wallet),
})

wallet.command('deselect', {
  description: "Clear the selected wallet, like the web wallet's log out. Wallets stay saved.",
  output: z.object({ selected: z.null() }),
  run: async () => {
    await deselectWallet()
    return { selected: null }
  },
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
  run: async ({ options }) => {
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
    return { ...created, warnings }
  },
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
  run: async ({ options }) => {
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
  },
})

wallet.command('accounts', {
  description: "List a phrase wallet's saved accounts",
  args: z.object({ wallet: walletArg }),
  mcp: readOnly,
  output: z.object({ accounts: z.array(walletSummarySchema) }),
  run: async ({ args }) => {
    const { wallet: target } = await resolveWallet(args.wallet)
    const wallets = await loadWallets()
    const selected = selectedWallet(wallets, await loadState())
    return { accounts: walletAccounts(target, wallets).map((w) => summarize(w, selected)) }
  },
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
  run: async ({ args, options }) => {
    const { wallet: target } = await resolveWallet(args.wallet)
    const template = parseTemplate(options.path)
    const password = await readPassword(options, walletLabel(target), target)
    const browser = await openAccounts(target, password)
    try {
      const rows = await browser.page(template, options.from, options.count)
      const chain = options.balances ? await chainFrom(options.chain) : null
      const activity = chain ? await accountActivity(rows.map((r) => r.address), chain, options.rpc) : []
      return {
        path: template,
        scheme: templateName(template),
        chain,
        accounts: rows.map((row, i) => ({
          ...row,
          balance: activity[i]?.balance ?? null,
          transactions: activity[i]?.transactions ?? null,
        })),
      }
    } finally {
      browser.close()
    }
  },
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
  run: async ({ args, options }) => {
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
      return { ...last, added }
    } finally {
      browser.close()
    }
  },
})

wallet.command('export', {
  description:
    'Export a wallet record (its encrypted keystore) or all of them, as the web wallet\'s "-DO_NOT_DELETE.json" files',
  args: z.object({ wallet: walletArg }),
  options: z.object({
    all: z.boolean().optional().describe('Every saved wallet, in one file'),
    out: z.string().optional().describe('File or folder to write. Without it, the record is the output (use --json)'),
  }),
  run: async ({ args, options }) => {
    const wallets = options.all ? await loadWallets() : [(await resolveWallet(args.wallet)).wallet]
    const content = options.all ? wallets : wallets[0]
    if (!options.out) return content
    const isDir = await stat(options.out).then((s) => s.isDirectory(), () => false)
    const file = isDir ? join(options.out, options.all ? EXPORT_ALL_FILE_NAME : exportFileName(wallets[0]!)) : options.out
    await writeFile(file, `${JSON.stringify(content, null, 2)}\n`, { mode: 0o600 })
    return { file, wallets: wallets.length }
  },
})

wallet.command('reveal', {
  description: "Show a wallet's secret phrase or private key. Only at a terminal, never to agents",
  args: z.object({ wallet: walletArg }),
  options: z.object({ passwordFile: passwordFileOption }),
  // A secret must never reach an MCP client, approved or not.
  mcp: false,
  output: z.object({ label: z.string(), address: z.string(), secret: z.string() }),
  run: async ({ args, options }) => {
    if (!canPrompt()) {
      throw new WalletError('TTY_REQUIRED', 'Secrets are only shown at a terminal', {
        hint: 'Run `ethnym wallet reveal` yourself, in a terminal.',
      })
    }
    const { wallet: target } = await resolveWallet(args.wallet)
    const password = isPasskeyWallet(target) ? '' : await readPassword(options, walletLabel(target))
    return { label: walletLabel(target), address: target.address, secret: await revealSecret(target, password) }
  },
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
  run: async ({ args, options }) => {
    const { wallet: target } = await resolveWallet(args.wallet)
    const label = walletLabel(target)
    await confirmOrYes(`Delete ${label} (${target.address})? Without a backup, it can't be restored.`, options.yes)
    // A passkey record is only a cache of the passkey, which can't be checked here.
    const password = isPasskeyWallet(target) ? '' : await readPassword(options, label)
    const summary = summarize(target)
    await deleteWallet(target, password)
    return { deleted: { ...summary, selected: false } }
  },
})

wallet.command('migrate', {
  description: 'Upgrade wallet records saved by older ETHnym apps to the current format. No keys change',
  output: z.object({
    upgraded: z.number(),
    newer: z.number().describe('Records from a newer app, left as they are'),
  }),
  run: () => migrateWallets(),
})
