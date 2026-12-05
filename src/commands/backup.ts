import { readFile, stat, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { Cli, z } from 'incur'
import { backupFileName, createBackup, openBackup, restoreBackup } from '../lib/backup'
import { WalletError } from '../lib/errors'
import { readNewPassword, readPassword } from '../lib/password'
import { passwordFileOption } from './shared'

export const backup = Cli.create('backup', {
  description:
    "Full-device backups in the web wallet's format: wallets, contacts, settings, sent transactions, custom tokens and NFTs, encrypted with a backup password",
})

const counts = z.object({ wallets: z.number(), contacts: z.number(), transactions: z.number(), rpcs: z.number(), tokens: z.number(), nfts: z.number() })
const restored = z.object({ added: z.number(), skipped: z.number() })

backup.command('export', {
  description: 'Write an encrypted backup file. Its password comes from a prompt, ETHNYM_BACKUP_PASSWORD or --password-file',
  options: z.object({
    out: z.string().default('.').describe('File or folder (default: this folder, as ethnym-cli-backup-YYYY-MM-DD.json)'),
    passwordFile: passwordFileOption,
  }),
  output: z.object({ file: z.string(), counts }),
  run: async ({ options }) => {
    const password = await readNewPassword({ passwordFile: options.passwordFile, envVar: 'ETHNYM_BACKUP_PASSWORD' }, 'the backup')
    const { backup: file, counts } = await createBackup(password)
    const isDir = await stat(options.out).then((s) => s.isDirectory(), () => false)
    const path = isDir ? join(options.out, backupFileName()) : options.out
    await writeFile(path, `${JSON.stringify(file, null, 2)}\n`, { mode: 0o600 })
    return { file: path, counts }
  },
})

backup.command('restore', {
  description: 'Restore a backup file into this device, keeping everything already here',
  args: z.object({ file: z.string().describe('Backup file (.json), from ethnym or the web wallet') }),
  options: z.object({ passwordFile: passwordFileOption }),
  output: z.object({
    wallets: restored,
    contacts: restored,
    transactions: restored,
    rpcs: restored,
    tokens: restored,
    nfts: restored,
  }),
  run: async ({ args, options }) => {
    let json: unknown
    try {
      json = JSON.parse(await readFile(args.file, 'utf8'))
    } catch {
      throw new WalletError('INVALID_INPUT', `${args.file} isn't a readable JSON file`)
    }
    const password = await readPassword({ passwordFile: options.passwordFile, envVar: 'ETHNYM_BACKUP_PASSWORD' }, 'the backup')
    return restoreBackup(await openBackup(json, password))
  },
})
