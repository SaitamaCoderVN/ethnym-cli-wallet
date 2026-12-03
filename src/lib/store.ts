import { chmod, mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { WalletError } from './errors'

/**
 * Where ethnym keeps its files: $ETHNYM_HOME, or ~/.ethnym. Each file holds one
 * of the web wallet's localStorage keys, as the same JSON:
 *
 *   wallets.json        "wallets": wallet records (docs/wallet-format.md)
 *   state.json          the selected wallet and chain (the web keeps a copy of the record)
 *   address-book.json   "address-book"
 *   custom-tokens.json  "customTokens"
 *   custom-nfts.json    "customNfts"
 *   settings.json       "wallet-settings"
 *   activity.json       the IndexedDB activity table
 */
export function ethnymHome(): string {
  return process.env.ETHNYM_HOME || join(homedir(), '.ethnym')
}

export type StoreFile =
  | 'wallets.json'
  | 'state.json'
  | 'address-book.json'
  | 'custom-tokens.json'
  | 'custom-nfts.json'
  | 'settings.json'
  | 'activity.json'
  | 'ssh-links.json'
  | 'touchid-links.json'

/** Creates the folder if needed. Only the user can read it: it holds encrypted keys. */
export async function ensureHome(): Promise<string> {
  const home = ethnymHome()
  await mkdir(home, { recursive: true, mode: 0o700 })
  // mkdir leaves an existing folder's mode alone.
  if (process.platform !== 'win32') await chmod(home, 0o700)
  return home
}

export async function readStore<T>(file: StoreFile, fallback: T): Promise<T> {
  let text: string
  try {
    text = await readFile(join(ethnymHome(), file), 'utf8')
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return fallback
    throw error
  }
  try {
    return JSON.parse(text) as T
  } catch {
    throw new WalletError('INVALID_INPUT', `${join(ethnymHome(), file)} isn't valid JSON`, {
      hint: 'Fix or move the file. ethnym never overwrites a file it cannot read.',
    })
  }
}

/**
 * Writes the file in one step: a temporary file, then a rename over the old
 * one, so a crash never leaves half a wallet list. Readable by the user only.
 */
export async function writeStore(file: StoreFile, value: unknown): Promise<void> {
  const home = await ensureHome()
  const path = join(home, file)
  const temp = `${path}.${process.pid}.${Date.now()}.tmp`
  try {
    await writeFile(temp, `${JSON.stringify(value, null, 2)}\n`, { mode: 0o600 })
    await rename(temp, path)
  } catch (error) {
    await rm(temp, { force: true })
    throw error
  }
}

export async function updateStore<T>(file: StoreFile, fallback: T, update: (value: T) => T | Promise<T>): Promise<T> {
  const next = await update(await readStore(file, fallback))
  await writeStore(file, next)
  return next
}
