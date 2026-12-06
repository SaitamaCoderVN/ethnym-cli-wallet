import { readFile, stat, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { Cli, z } from 'incur'
import { backupFileName, createBackup, createPlainBackup, isPlainBackup, openBackup, openPlainBackup, restoreBackup } from '../lib/backup'
import { WalletError } from '../lib/errors'
import { readNewPassword, readPassword } from '../lib/password'
import { andList, count, explained, said } from './explain'
import { confirmOrYes, passwordFileOption } from './shared'

/** What a backup holds, in words: "2 wallets, 3 contacts and 46 sent transactions". */
const NOUNS: Record<string, [string, string]> = {
  wallets: ['wallet', 'wallets'],
  contacts: ['contact', 'contacts'],
  transactions: ['sent transaction', 'sent transactions'],
  rpcs: ['RPC', 'RPCs'],
  tokens: ['custom token', 'custom tokens'],
  nfts: ['NFT collection', 'NFT collections'],
  safes: ['Safe', 'Safes'],
  proposals: ['Safe proposal', 'Safe proposals'],
  logs: ['log entry', 'log entries'],
}
const noun = (key: string, n: number) => count(n, NOUNS[key]?.[0] ?? key, NOUNS[key]?.[1])

export const backup = Cli.create('backup', {
  description:
    "Full-device backups: wallets, contacts, settings, sent transactions, custom tokens and NFTs, Safes and their proposals, and the logs. Encrypted with a backup password in the web wallet's format, or plain JSON with --plain",
})

const counts = z.object({
  wallets: z.number(),
  contacts: z.number(),
  transactions: z.number(),
  rpcs: z.number(),
  tokens: z.number(),
  nfts: z.number(),
  safes: z.number(),
  proposals: z.number(),
  logs: z.number(),
})
const restored = z.object({ added: z.number(), skipped: z.number() })

backup.command('export', {
  description:
    'Write a backup file: encrypted with a backup password (from a prompt, ETHNYM_BACKUP_PASSWORD or --password-file), or with --plain, readable JSON. In a plain backup, wallet keys stay encrypted with their own passwords, but addresses, contacts, history and Safes are in the clear',
  options: z.object({
    out: z.string().default('.').describe('File or folder (default: this folder, as ethnym-cli-backup-YYYY-MM-DD.json)'),
    passwordFile: passwordFileOption,
    plain: z.boolean().optional().describe('Plain JSON, not encrypted. Asks first at a terminal; needs --yes without one'),
    yes: z.boolean().optional().describe('With --plain: write it without asking'),
  }),
  alias: { yes: 'y' },
  output: z.object({ file: z.string(), encrypted: z.boolean(), counts }),
  run: explained(async ({ options }) => {
    let made: { backup: unknown; counts: z.infer<typeof counts> }
    if (options.plain) {
      await confirmOrYes(
        'Write a plain backup? Wallet keys stay encrypted with their passwords, but anyone with the file sees your addresses, contacts, transactions and Safes.',
        options.yes,
      )
      made = await createPlainBackup()
    } else {
      const password = await readNewPassword({ passwordFile: options.passwordFile, envVar: 'ETHNYM_BACKUP_PASSWORD' }, 'the backup')
      made = await createBackup(password)
    }
    const { backup: file, counts: written } = made
    const isDir = await stat(options.out).then((s) => s.isDirectory(), () => false)
    const path = isDir ? join(options.out, backupFileName(new Date(), { plain: !!options.plain })) : options.out
    await writeFile(path, `${JSON.stringify(file, null, 2)}\n`, { mode: 0o600 })
    const held = Object.entries(written).filter(([, n]) => n > 0).map(([key, n]) => noun(key, n))
    const how = options.plain
      ? 'It is plain JSON: wallet keys stay encrypted with their own passwords, but anyone with the file sees your addresses, contacts, transactions and Safes.'
      : 'It is encrypted with the backup password: without the password the file is useless, so keep them apart, and away from this device.'
    return said(
      { file: path, encrypted: !options.plain, counts: written },
      `Wrote a backup of this device to ${path}: ${held.length ? andList(held) : 'nothing yet'}. ${how} \`ethnym backup restore\`${options.plain ? '' : ' or the web wallet'} restores it.`,
    )
  }),
})

backup.command('restore', {
  description: 'Restore a backup file into this device, keeping everything already here. Encrypted backups ask for their password; plain ones open as they are',
  args: z.object({ file: z.string().describe('Backup file (.json), from ethnym or the web wallet, encrypted or plain') }),
  options: z.object({ passwordFile: passwordFileOption }),
  output: z.object({
    wallets: restored,
    contacts: restored,
    transactions: restored,
    rpcs: restored,
    tokens: restored,
    nfts: restored,
    safes: restored,
    proposals: restored,
    logs: restored,
  }),
  run: explained(async ({ args, options }) => {
    let json: unknown
    try {
      json = JSON.parse(await readFile(args.file, 'utf8'))
    } catch {
      throw new WalletError('INVALID_INPUT', `${args.file} isn't a readable JSON file`)
    }
    const result = isPlainBackup(json)
      ? await restoreBackup(openPlainBackup(json))
      : await restoreBackup(await openBackup(json, await readPassword({ passwordFile: options.passwordFile, envVar: 'ETHNYM_BACKUP_PASSWORD' }, 'the backup')))
    const added = Object.entries(result).filter(([, r]) => r.added > 0).map(([key, r]) => noun(key, r.added))
    const skipped = Object.values(result).reduce((n, r) => n + r.skipped, 0)
    return said(
      result,
      `Restored ${args.file}, keeping everything already on this device. Added ${added.length ? andList(added) : 'nothing new'}.${skipped ? ` ${count(skipped, 'item was', 'items were')} already here, and stayed as ${skipped === 1 ? 'it was' : 'they were'}.` : ''}`,
    )
  }),
})
