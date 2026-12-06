import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { Cli, z } from 'incur'
import { decryptSecret, importWallet, secretToString } from '@/lib/ethnym-wallet'
import { type ShareLabel, extractShares, shareFileName, shareText, shareTitle } from '@/lib/shamir-share-text'
import { createShamirBackup, openShamirWallet, shamirWalletAccount } from '@/lib/shamir-wallet'
import { forgetSessionSecrets } from '@/lib/session-secrets'
import { passphraseError, type ShareProgress, shareProgress } from '@/lib/slip39'
import { WalletError } from '../lib/errors'
import { readInput } from '../lib/input'
import { readNewPassword, readPassword } from '../lib/password'
import { report } from '../lib/progress'
import { canPrompt, promptSecret } from '../lib/prompt'
import { describeScheme, parseScheme, toSlip39 } from '../lib/shamir-scheme'
import { normalizeSecret, withWalletErrors } from '../lib/wallets'
import { passwordFileOption } from './shared'

// ── Keystore tool ────────────────────────────────────────────────────────────

export const keystore = Cli.create('keystore', {
  description: 'Convert a secret phrase or private key to a v3 keystore file and back. Nothing is saved as a wallet',
})

keystore.command('encrypt', {
  description: 'Encrypt a secret phrase or private key (typed, or piped with --stdin) into a keystore record',
  options: z.object({
    name: z.string().describe('Name stored in the record'),
    stdin: z.boolean().optional().describe('Read the secret phrase or private key from stdin instead of a prompt'),
    out: z.string().optional().describe('File to write. Without it, the record is the output (use --json)'),
    passwordFile: passwordFileOption,
  }),
  mcp: false,
  run: async ({ options }) => {
    const secret = normalizeSecret(
      await readInput({
        stdin: options.stdin,
        label: 'Secret phrase or private key: ',
        hint: 'Pipe it with --stdin, or run in a terminal.',
      }),
    )
    const password = await readNewPassword(options, 'the keystore')
    const record = withWalletErrors(() => importWallet(secret.secret, password, options.name))
    if (!options.out) return record
    await writeFile(options.out, `${JSON.stringify(record, null, 2)}\n`, { mode: 0o600 })
    return { file: options.out, address: record.address }
  },
})

keystore.command('decrypt', {
  description: 'Show the secret in a keystore file. Only at a terminal, never to agents',
  args: z.object({ file: z.string().describe('Keystore or wallet export (.json)') }),
  options: z.object({ passwordFile: passwordFileOption }),
  mcp: false,
  output: z.object({ type: z.string(), secret: z.string() }),
  run: async ({ args, options }) => {
    if (!canPrompt()) throw new WalletError('TTY_REQUIRED', 'Secrets are only shown at a terminal')
    let json: Parameters<typeof decryptSecret>[0]
    try {
      json = JSON.parse(await readFile(args.file, 'utf8'))
    } catch {
      throw new WalletError('INVALID_INPUT', `${args.file} isn't a readable JSON file`)
    }
    if (!json || typeof json !== 'object' || !('crypto' in json)) throw new WalletError('INVALID_INPUT', "That file isn't a keystore")
    const password = await readPassword(options, args.file)
    const secret = withWalletErrors(() => decryptSecret(json, password))
    return { type: secret.type, secret: secretToString(secret) }
  },
})

// ── Shamir (SLIP-39) ─────────────────────────────────────────────────────────

export const shamir = Cli.create('shamir', {
  description: "Shamir backups (SLIP-39, Trezor's scheme): the shares are the wallet, and nothing is saved on this device",
})

shamir.command('create', {
  description: 'Make a new wallet as Shamir shares, written to text files (or shown at a terminal)',
  options: z.object({
    shares: z.string().default('2of3').describe('How many shares restore the wallet, of how many made: 2of3 makes 3 shares, and any 2 of them restore it'),
    group: z.array(z.string()).optional().describe('Several groups instead, each like family:2of3 (repeat the option)'),
    groupsNeeded: z.number().optional().describe('With --group: how many groups restore it (default: all)'),
    strength: z.enum(['128', '256']).default('128').describe('128 bits makes 20-word shares, 256 bits 33-word shares'),
    name: z.string().default('').describe('Name printed on the shares'),
    outDir: z.string().optional().describe('Folder for one .txt file per share'),
  }),
  // Shares are secrets: never handed to an MCP client.
  mcp: false,
  run: async ({ options }) => {
    const scheme = parseScheme(options.group?.length ? options.group : [options.shares], options.group?.length ? options.groupsNeeded : 1)
    if (!options.outDir && !canPrompt()) {
      throw new WalletError('TTY_REQUIRED', 'Shares are only shown at a terminal', { hint: 'Pass --out-dir to write them to files.' })
    }
    report('Making a new secret and splitting it into shares…')
    const backup = await createShamirBackup(Number(options.strength) as 128 | 256, toSlip39(scheme))
    const shares = backup.groups.flatMap((words, groupIndex) =>
      words.map((share, memberIndex) => {
        const group = scheme.groups[groupIndex]!
        const label: ShareLabel = {
          name: options.name.trim(),
          groupIndex,
          groupCount: scheme.groups.length,
          groupName: group.name,
          groupThreshold: scheme.groupThreshold,
          memberIndex,
          memberCount: group.count,
          memberThreshold: group.threshold,
        }
        return { label, words: share }
      }),
    )
    const summary = { address: backup.address, scheme: describeScheme(scheme) }
    if (!options.outDir) return { ...summary, shares: shares.map(({ label, words }) => ({ title: shareTitle(label), words })) }

    await mkdir(options.outDir, { recursive: true, mode: 0o700 })
    const files = []
    for (const { label, words } of shares) {
      const file = join(options.outDir, shareFileName(label))
      await writeFile(file, shareText(words, label), { mode: 0o600 })
      files.push(file)
    }
    return { ...summary, files }
  },
})

shamir.command('open', {
  description:
    'Combine shares (files, or pasted at a prompt) and show the wallet\'s address. Nothing is saved: the shares stay the wallet',
  args: z.object({ files: z.array(z.string()).optional().describe('Share .txt files') }),
  options: z.object({
    stdin: z.boolean().optional().describe('Read shares from stdin instead of a prompt'),
    passphrase: z.boolean().optional().describe('Ask for a passphrase: each one opens a different hidden wallet'),
    account: z.number().default(1).describe('Account number on the wallet; 1 is the first'),
  }),
  mcp: false,
  output: z.object({ address: z.string(), account: z.number(), hidden: z.boolean() }),
  run: async ({ args, options }) => {
    let progress: ShareProgress
    if (args.files?.length || options.stdin || !canPrompt()) {
      const texts = args.files?.length
        ? await Promise.all(args.files.map(readShareFile))
        : [await readInput({ stdin: options.stdin, label: '', hint: 'Pass share files, or pipe them with --stdin.' })]
      progress = progressOf(texts.join('\n'), [])
    } else {
      // At a terminal, one share per prompt until there are enough.
      let shares: string[] = []
      progress = progressOf('', shares)
      while (!progress.ready) {
        const needed = progress.groups.length
          ? ` (${progress.groups.map((g) => `group ${g.index + 1}: ${g.have} of ${g.threshold}`).join(', ')})`
          : ''
        const text = await promptSecret(`Share ${shares.length + 1}${needed}: `)
        if (!text.trim()) throw new WalletError('INVALID_INPUT', 'Stopped before there were enough shares')
        progress = progressOf(text, shares)
        shares = [...new Set([...shares, ...extractShares(text).shares])]
      }
    }
    if (!progress.ready) {
      const have = progress.groups.filter((g) => g.complete).length
      throw new WalletError('INVALID_INPUT', `Not enough shares yet: ${have} of ${progress.groupThreshold} groups complete`, {
        hint: progress.groups.map((g) => `group ${g.index + 1}: ${g.have} of ${g.threshold}`).join(', '),
      })
    }
    let passphrase = ''
    if (options.passphrase) {
      if (!canPrompt()) throw new WalletError('TTY_REQUIRED', 'A passphrase is typed at a terminal')
      passphrase = await promptSecret('Passphrase: ')
      const error = passphraseError(passphrase)
      if (error) throw new WalletError('INVALID_INPUT', error)
    }
    report('Combining the shares…')
    const opened = await openShamirWallet(progress.selection, passphrase, 'Shamir wallet')
    try {
      const account = options.account > 1 ? shamirWalletAccount(opened, options.account - 1) : opened
      return { address: account.address, account: options.account, hidden: passphrase !== '' }
    } finally {
      forgetSessionSecrets(opened.id)
    }
  },
})

async function readShareFile(file: string): Promise<string> {
  try {
    return await readFile(file, 'utf8')
  } catch {
    throw new WalletError('INVALID_INPUT', `Can't read ${file}`)
  }
}

/** Progress toward a backup from the shares already in hand plus those found in `text`. */
function progressOf(text: string, have: string[]): ShareProgress {
  const { shares, errors } = extractShares(text)
  if (text.trim() && errors.length) throw new WalletError('INVALID_INPUT', errors.join('; '))
  try {
    // The same share entered twice counts once.
    return shareProgress([...new Set([...have, ...shares])])
  } catch (error) {
    throw new WalletError('INVALID_INPUT', (error as Error).message)
  }
}
