import { z } from 'incur'
import { getAddress } from 'viem'
import { walletLabel } from '@/lib/wallet-meta'
import { type ChainName, chainNames } from '../lib/chains'
import { resolveTarget, type Target } from '../lib/network'
import { defaultChain } from '../lib/settings-store'
import { findWalletByLabel, resolveWallet } from '../lib/wallets'
import { WalletError } from '../lib/errors'
import { canPrompt, confirm } from '../lib/prompt'
import { MESSAGE_MAX_BYTES } from '../lib/message'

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
  .describe('File with the password, instead of a prompt (ETHNYM_PASSWORD also works)')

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

export const chainOption = z.enum(chainNames).optional().describe('Chain to use (default: the one from `ethnym settings chain`, or ethereum)')
export const speedOption = z.enum(['slow', 'normal', 'fast']).default('normal').describe("Network fee: slow is 0.9× the network's going rate, normal 1×, fast 1.1×")
export const waitOption = z.boolean().default(true).describe("Wait until it's mined")
export const rpcOption = z.url().optional().describe("RPC URL to use (default: the chain's custom RPC, else rpc.zxstim.com)")

export const messageOption = z
  .string()
  .optional()
  .describe(
    `A message to send with the ETH (the native currency), as the transaction's data: public on-chain, for good. Text up to ${MESSAGE_MAX_BYTES} bytes. Not with a token, and not to a contract`,
  )

/** The --chain option, or the default chain from settings. */
export async function chainFrom(option: ChainName | undefined): Promise<ChainName> {
  return option ?? (await defaultChain())
}

/** The address a read command is about: the target given, or the selected wallet's. */
export async function ownerAddress(target: string | undefined, chain: ChainName, rpcUrl?: string): Promise<Target> {
  if (target?.trim()) {
    return resolveTarget(target, { mainnetRpcUrl: chain === 'ethereum' ? rpcUrl : undefined, findWallet: findWalletByLabel })
  }
  const { wallet } = await resolveWallet()
  return { address: getAddress(wallet.address), ensName: null, walletLabel: walletLabel(wallet) }
}
