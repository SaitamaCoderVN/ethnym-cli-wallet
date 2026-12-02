import { z } from 'incur'
import { WalletError } from '../lib/errors'
import { canPrompt, confirm } from '../lib/prompt'

/** What every command says about a wallet. */
export const walletSummarySchema = z.object({
  id: z.string(),
  name: z.string(),
  label: z.string().describe('Name as shown, e.g. "Main · Account 2"'),
  address: z.string().describe('Full checksummed address'),
  type: z.string().describe('secret-phrase, private-key or passkey'),
  account: z.number().nullable().describe('Account number on the phrase (1 is the first)'),
  path: z.string().nullable().describe('BIP-32 derivation path'),
  status: z.enum(['current', 'outdated', 'newer']),
  selected: z.boolean(),
  unlock: z.enum(['password', 'passkey', 'unsupported']).describe('passkey wallets only unlock in the web wallet'),
})

export const walletArg = z
  .string()
  .optional()
  .describe('Wallet name, address or id (default: the selected wallet)')

export const passwordFileOption = z
  .string()
  .optional()
  .describe('File holding the password, instead of a prompt. ETHNYM_PASSWORD also works.')

/**
 * Asks before an irreversible step. --yes skips it; without a terminal it is
 * required, since agents can't answer a prompt.
 */
export async function confirmOrYes(question: string, yes: boolean | undefined): Promise<void> {
  if (yes) return
  if (!canPrompt()) {
    throw new WalletError('TTY_REQUIRED', 'This needs confirmation', { hint: 'Pass --yes to confirm without a prompt.' })
  }
  if (!(await confirm(question))) throw new WalletError('INVALID_INPUT', 'Cancelled')
}
