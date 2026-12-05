import { readFile, stat, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { Cli, z } from 'incur'
import { backupFileName, createBackup, createPlainBackup, isPlainBackup, openBackup, openPlainBackup, restoreBackup } from '../lib/backup'
import { WalletError } from '../lib/errors'
import { readNewPassword, readPassword } from '../lib/password'
import { confirmOrYes, passwordFileOption } from './shared'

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
  run: async ({ options }) => {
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
    return { file: path, encrypted: !options.plain, counts: written }
  },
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
  run: async ({ args, options }) => {
    let json: unknown
    try {
      json = JSON.parse(await readFile(args.file, 'utf8'))
    } catch {
      throw new WalletError('INVALID_INPUT', `${args.file} isn't a readable JSON file`)
    }
    if (isPlainBackup(json)) return restoreBackup(openPlainBackup(json))
    const password = await readPassword({ passwordFile: options.passwordFile, envVar: 'ETHNYM_BACKUP_PASSWORD' }, 'the backup')
    return restoreBackup(await openBackup(json, password))
  },
})
