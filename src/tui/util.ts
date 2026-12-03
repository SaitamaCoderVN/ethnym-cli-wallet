import type { Wallet } from '@/types/wallet'
import { withProgress } from '../lib/progress'
import { passwordFromSshAgent } from '../lib/ssh-link'

/**
 * Shows `first` right away, then the lib's progress messages as they come,
 * while `fn` runs. `setBusy` is the panel's loader message.
 */
export function track<T>(setBusy: (message: string) => void, first: string, fn: () => Promise<T>): Promise<T> {
  setBusy(first)
  return withProgress(setBusy, fn)
}

/** Lets the screen show a message before synchronous work (key derivation) blocks it. */
export const paint = () => new Promise((resolve) => setTimeout(resolve, 30))

/** A wallet's password when no one needs to type it: ETHNYM_PASSWORD, or its linked SSH key. */
export async function knownPassword(wallet: Wallet): Promise<string | undefined> {
  if (process.env.ETHNYM_PASSWORD) return process.env.ETHNYM_PASSWORD
  return passwordFromSshAgent(wallet).catch(() => undefined)
}

/** An error as one line for a status message. */
export function errorText(error: unknown): string {
  if (error instanceof Error) {
    const hint = (error as { hint?: string }).hint
    return hint ? `${error.message}. ${hint}` : error.message
  }
  return String(error)
}

export type Status = { tone: 'ok' | 'error' | 'info'; text: string } | undefined

export const toneColor = { ok: 'green', error: 'red', info: 'yellow' } as const
