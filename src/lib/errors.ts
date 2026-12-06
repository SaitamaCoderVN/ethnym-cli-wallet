import { Errors } from 'incur'

export type WalletErrorCode =
  | 'INVALID_TARGET'
  | 'ENS_NOT_FOUND'
  | 'CHAIN_MISMATCH'
  | 'RPC_ERROR'
  | 'OFFLINE'
  | 'NOT_FOUND'
  // Sending
  | 'INSUFFICIENT_FUNDS'
  | 'NOT_OWNER'
  | 'TX_REVERTED'
  | 'TX_TIMEOUT'
  | 'NOT_PENDING'
  | 'REPLACEMENT_UNDERPRICED'
  | 'NONCE_USED'
  // Safe accounts
  | 'SAFE_UNSUPPORTED'
  | 'SAFE_THRESHOLD_NOT_MET'
  | 'UNSAFE_TRANSACTION'
  | 'SAFE_NONCE_USED'
  | 'STORAGE_ERROR'
  | 'DATABASE_TOO_NEW'
  | 'UPDATE_FAILED'
  // Wallets
  | 'NO_WALLETS'
  | 'NO_WALLET_SELECTED'
  | 'WALLET_NOT_FOUND'
  | 'AMBIGUOUS_WALLET'
  | 'UNSUPPORTED_WALLET'
  | 'PASSKEY_UNSUPPORTED'
  | 'INVALID_SECRET'
  | 'INVALID_INPUT'
  | 'DUPLICATE'
  // Unlocking
  | 'PASSWORD_REQUIRED'
  | 'WRONG_PASSWORD'
  | 'TTY_REQUIRED'
  // ethnym agent and ssh-agent
  | 'AGENT_UNAVAILABLE'
  | 'CONFIRM_DENIED'
  | 'CONFIRM_TIMEOUT'
  | 'CONFIRM_UNAVAILABLE'
  | 'SSH_AGENT_UNAVAILABLE'
  | 'SSH_KEY_NOT_FOUND'
  | 'SSH_KEY_UNSUPPORTED'
  // Delegation (EIP-7702) and the gas station
  | 'NO_GAS_STATION'
  | 'DELEGATION_REQUIRED'
  // Touch ID (macOS)
  | 'TOUCHID_UNAVAILABLE'
  | 'TOUCHID_CANCELLED'
  | 'TOUCHID_TIMEOUT'
  | 'TOUCHID_LINK_BROKEN'
  // zxstim-rpc credits (rpc-account.ts)
  | 'NOT_SIGNED_IN'
  | 'OUT_OF_CREDITS'
  | 'KEY_REJECTED'

/**
 * An expected failure with a stable code that agents can branch on.
 * It extends IncurError, so a command can just throw it and incur renders the
 * error envelope (code, message, retryable) and exits non-zero.
 */
export class WalletError extends Errors.IncurError {
  override name = 'WalletError'
  declare code: WalletErrorCode

  constructor(code: WalletErrorCode, message: string, options: { retryable?: boolean; hint?: string } = {}) {
    super({ code, message, ...options })
  }
}
