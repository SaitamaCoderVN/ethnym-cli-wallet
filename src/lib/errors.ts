import { Errors } from 'incur'

export type WalletErrorCode = 'INVALID_TARGET' | 'ENS_NOT_FOUND' | 'CHAIN_MISMATCH' | 'RPC_ERROR'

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
