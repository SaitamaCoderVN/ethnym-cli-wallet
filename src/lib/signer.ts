import { type Address, type LocalAccount, serializeTransaction, type TransactionSerializable } from 'viem'
import { toAccount } from 'viem/accounts'
import { unlockWallet } from '@/lib/ethnym-wallet'
import { isPasskeyWallet, needsPassword, walletLabel } from '@/lib/wallet-meta'
import type { Wallet } from '@/types/wallet'
import { agentRequest, unwrap } from './agent/client'
import { type SafeTx, safeTxToJson } from './safe/safe-tx'
import { WalletError } from './errors'
import { type PasswordSource, readPassword } from './password'
import { report, reportBeforeBlocking } from './progress'
import { confirmPrefs } from './settings-store'
import { passwordFromSshAgent } from './ssh-link'
import { hasTouchIdLink } from './touchid-link'
import { withWalletErrors } from './wallets'

export type SignerOptions = PasswordSource & {
  /** The password itself, from the interactive UI's own field. */
  password?: string | undefined
  /** A hidden wallet's passphrase. */
  passphrase?: string | undefined
  /** For the agent's confirmation dialog: the token being sent. */
  hint?: { symbol?: string | undefined; decimals?: number | undefined }
}

/** A signature can wait for the person at the desktop (--confirm). */
const AGENT_SIGN_TIMEOUT_MS = 150_000

/**
 * An account that signs for a wallet. If the ethnym agent holds it (`ethnym
 * unlock`), the agent signs and the key never enters this process. Otherwise
 * the wallet is opened with its password: --password-file, ETHNYM_PASSWORD, a
 * linked SSH key, Touch ID, or a prompt at a terminal.
 */
export async function walletSigner(wallet: Wallet, options: SignerOptions = {}): Promise<LocalAccount & { via: 'agent' | 'password' }> {
  const status = await agentRequest({ type: 'status' }).catch(() => undefined)
  const held = status?.ok ? status.keys?.find((k) => k.address.toLowerCase() === wallet.address.toLowerCase()) : undefined
  if (held) return { ...agentAccount(wallet.address as Address, options.hint, held.confirm), via: 'agent' }

  if (isPasskeyWallet(wallet)) {
    throw new WalletError('PASSKEY_UNSUPPORTED', `${walletLabel(wallet)} is a passkey wallet, which only the web wallet can unlock`)
  }
  const password = !needsPassword(wallet) ? '' : (options.password ?? (await readPassword(options, walletLabel(wallet), wallet)))
  if (needsPassword(wallet)) await reportBeforeBlocking(`Decrypting ${walletLabel(wallet)}'s keystore…`)
  const account = await withWalletErrors(() => unlockWallet(wallet, password, options.passphrase ?? ''))
  return Object.assign(account as LocalAccount, { via: 'password' as const })
}

/** An account whose transactions the ethnym agent signs. */
function agentAccount(address: Address, hint: SignerOptions['hint'], confirm: boolean): LocalAccount {
  const unsupported = async (): Promise<never> => {
    throw new WalletError('INVALID_INPUT', 'The ethnym agent only signs transactions')
  }
  return toAccount({
    address,
    signMessage: unsupported,
    // Only a Safe transaction, sent as its fields: the agent describes it and works out the hash itself.
    async signTypedData(typed) {
      const domain = typed.domain as { chainId?: number | bigint; verifyingContract?: Address } | undefined
      const keys = Object.keys(domain ?? {}).sort().join(',')
      if (typed.primaryType !== 'SafeTx' || keys !== 'chainId,verifyingContract' || !domain?.verifyingContract) return unsupported()
      report(
        !confirm
          ? 'Signing the Safe transaction with the ethnym agent…'
          : (await confirmPrefs()).style === 'touchid'
            ? 'Waiting for you to approve the Safe transaction with Touch ID…'
            : 'Waiting for you to approve the Safe transaction in the desktop dialog…',
      )
      const response = await agentRequest(
        {
          type: 'sign-safe-tx',
          address,
          chainId: Number(domain.chainId),
          safe: domain.verifyingContract,
          tx: safeTxToJson(typed.message as unknown as SafeTx),
          hint,
        },
        { timeoutMs: AGENT_SIGN_TIMEOUT_MS },
      )
      return unwrap(response).signed as `0x${string}`
    },
    async signTransaction(transaction) {
      report(
        !confirm
          ? 'Signing with the ethnym agent…'
          : (await confirmPrefs()).style === 'touchid'
            ? 'Waiting for you to approve it with Touch ID…'
            : 'Waiting for you to approve it in the desktop dialog…',
      )
      const response = await agentRequest(
        { type: 'sign-transaction', address, transaction: serializeTransaction(transaction as TransactionSerializable), hint },
        { timeoutMs: AGENT_SIGN_TIMEOUT_MS },
      )
      return unwrap(response).signed as `0x${string}`
    },
  })
}

/**
 * Whether a wallet can sign without anyone typing its password: it's held by
 * the ethnym agent, ETHNYM_PASSWORD is set, its SSH key is loaded, it has a
 * Touch ID link, or it's a session wallet whose secret is in memory. The UI
 * asks for a password only when this is false.
 */
export async function signsWithoutPassword(wallet: Wallet): Promise<boolean> {
  if (!needsPassword(wallet)) return !isPasskeyWallet(wallet)
  const status = await agentRequest({ type: 'status' }).catch(() => undefined)
  if (status?.ok && status.keys?.some((k) => k.address.toLowerCase() === wallet.address.toLowerCase())) return true
  if (process.env.ETHNYM_PASSWORD) return true
  if ((await passwordFromSshAgent(wallet).catch(() => undefined)) !== undefined) return true
  return hasTouchIdLink(wallet)
}
