import { type Address, concat, getAddress, type Hex, keccak256, numberToHex, pad, parseSignature, stringToHex } from 'viem'
import { walletLabel } from '@/lib/wallet-meta'
import type { Wallet } from '@/types/wallet'
import { rpcServerUrl } from './chains'
import { WalletError } from './errors'
import { addLog } from './logs'
import { hostOf, report } from './progress'
import { type CreditsSeen, creditsSeen, keyHashOf, rememberCredits } from './rpc-usage'
import { assertOnline } from './settings-store'
import { type SignerOptions, walletSigner } from './signer'
import { readDoc, writeDoc } from './store'
import { loadWallets } from './wallets'

/**
 * A zxstim-rpc account: prepaid credits for the paid RPC route, bought on-chain
 * (rpc-pay.ts). Mullvad-style: no email, no address on the server, only a
 * 32-byte secret. Any wallet can derive it, from a signature of one fixed
 * message, so the account follows the wallet into any app: MetaMask, a
 * hardware wallet, the other ETHnym apps.
 *
 *   signature      = personal_sign(ACCOUNT_MESSAGE) by the wallet (EIP-191),
 *                    as r ‖ s with s in its low form (v left out), so wallets
 *                    that return v as 0/1 or 27/28 agree
 *   account_secret = keccak256("zxstim-rpc/secret/v1" ‖ r ‖ s)
 *   api_key(k)     = keccak256("zxstim-rpc/key/v1" ‖ account_secret ‖ uint256(k))
 *
 * and, as zxstim-rpc defines them (its src/lib/keccak.ts):
 *
 *   account id     = keccak256("zxstim-rpc/account/v1" ‖ account_secret)
 *   view key       = keccak256("zxstim-rpc/view/v1" ‖ account_secret)
 *   memo(chain, n) = keccak256("zxstim-rpc/pay/v2" ‖ view_key ‖ uint256(chainId) ‖ uint256(n))
 *
 * ‖ is abi.encodePacked: tags as UTF-8, uint256 as 32 bytes big-endian. Keys
 * count k = 0, 1, …: a revoked key stays revoked, so the next is k + 1.
 *
 * The rule needs deterministic signatures (RFC 6979), which ethnym's keys and
 * nearly every wallet make; ethnym signs twice and stops if they differ. Anyone
 * holding the signature has the account (its credits and the privacy of its
 * payments, never funds), so a wallet should sign it only for an app it
 * trusts. ethnym signs it here, never for a dapp.
 *
 * Kept here (the 'rpc-account' document): the API key in use, to use the paid
 * route and read the balance, and the view key, to pay without signing again.
 * The account secret never is: signing in again derives it. Not in backups:
 * signing in again on any device gets the same account back.
 */

/** The message every wallet signs for its zxstim-rpc account. Changing a byte changes every account: it's versioned. */
export const ACCOUNT_MESSAGE = [
  'zxstim-rpc account',
  '',
  'Signing this opens your prepaid RPC account. Anyone with this signature controls the account and its credits, so sign it only in a wallet or app you trust.',
  '',
  'Version: 1',
].join('\n')

const SECP256K1_N = 0xfffffffffffffffffffffffffffffffebaaedce6af48a03bbfd25e8cd0364141n

const uint256 = (value: number | bigint) => pad(numberToHex(value), { size: 32 })
const tag = (text: string) => stringToHex(text)

/** The signature as the rule uses it: r ‖ s, s in its low form. */
export function canonicalSignature(signature: Hex): Hex {
  const { r, s } = parseSignature(signature)
  const sValue = BigInt(s)
  const low = sValue > SECP256K1_N / 2n ? SECP256K1_N - sValue : sValue
  return concat([pad(r, { size: 32 }), uint256(low)])
}

export function accountSecretOf(signature: Hex): Hex {
  return keccak256(concat([tag('zxstim-rpc/secret/v1'), canonicalSignature(signature)]))
}

export function apiKeyOf(accountSecret: Hex, k: number): Hex {
  return keccak256(concat([tag('zxstim-rpc/key/v1'), accountSecret, uint256(k)]))
}

export function accountIdOf(accountSecret: Hex): Hex {
  return keccak256(concat([tag('zxstim-rpc/account/v1'), accountSecret]))
}

export function viewKeyOf(accountSecret: Hex): Hex {
  return keccak256(concat([tag('zxstim-rpc/view/v1'), accountSecret]))
}

export function memoOf(viewKey: Hex, chainId: number, n: number): Hex {
  return keccak256(concat([tag('zxstim-rpc/pay/v2'), viewKey, uint256(chainId), uint256(n)]))
}

// ── What's kept here ─────────────────────────────────────────────────────────

/** The signed-in account, as kept in the 'rpc-account' document. Holds the API key and view key: never output it. */
export type RpcAccountRecord = {
  /** The wallet that signed in. */
  address: Address
  accountId: Hex
  /** k of the API key in use. */
  keyIndex: number
  apiKey: Hex
  viewKey: Hex
  signedInAt: string
}

/** What's safe to show about the account: no key, no secret. */
export type RpcAccountSummary = {
  address: string
  /** The wallet's label, or null when it's no longer saved here. */
  wallet: string | null
  accountId: string
  /** keccak256 of the API key in use: how the server knows it, and how `ethnym rpc new-key` revokes it. */
  keyHash: string
  keyIndex: number
  signedInAt: string
  /** The balance the last paid answer or balance read gave, or null. */
  credits: CreditsSeen | null
}

/** The signed-in account, or undefined. */
export function rpcAccount(): RpcAccountRecord | undefined {
  return readDoc<RpcAccountRecord | null>('rpc-account', null) ?? undefined
}

/** The signed-in account, or a coded error saying how to sign in. */
export function requireRpcAccount(): RpcAccountRecord {
  const account = rpcAccount()
  if (!account) {
    throw new WalletError('NOT_SIGNED_IN', 'No zxstim-rpc account is signed in', {
      hint: 'Sign in with a wallet: `ethnym rpc login --wallet <name>`. It signs a message; nothing is sent on-chain.',
    })
  }
  return account
}

export async function summarize(account: RpcAccountRecord): Promise<RpcAccountSummary> {
  const wallet = (await loadWallets()).find((w) => w.address.toLowerCase() === account.address.toLowerCase())
  const keyHash = keyHashOf(account.apiKey)
  return {
    address: account.address,
    wallet: wallet ? walletLabel(wallet) : null,
    accountId: account.accountId,
    keyHash,
    keyIndex: account.keyIndex,
    signedInAt: account.signedInAt,
    credits: creditsSeen(keyHash) ?? null,
  }
}

// ── zxstim-rpc's account API ─────────────────────────────────────────────────

type Reply = { status: number; body: { error?: unknown; credits?: unknown; status?: unknown } }

/** One request to zxstim-rpc's /v1 API. Errors never carry the secret or key. */
async function api(path: string, init: { method: string; authorization: string; body?: unknown }): Promise<Reply> {
  await assertOnline()
  const host = hostOf(rpcServerUrl())
  let response: Response
  try {
    response = await fetch(`${rpcServerUrl()}${path}`, {
      method: init.method,
      headers: { authorization: init.authorization, ...(init.body ? { 'content-type': 'application/json' } : {}) },
      ...(init.body ? { body: JSON.stringify(init.body) } : {}),
      signal: AbortSignal.timeout(30_000),
    })
  } catch {
    throw new WalletError('RPC_ERROR', `${host} didn't answer`, { retryable: true, hint: 'Check the connection and try again.' })
  }
  let body: Reply['body'] = {}
  try {
    body = (await response.json()) as Reply['body']
  } catch {}
  if (response.status === 503 || response.status === 429 || response.status >= 500) {
    throw new WalletError('RPC_ERROR', `${host} is busy or couldn't read a chain (HTTP ${response.status})`, {
      retryable: true,
      hint: `Try again in a moment.${response.headers.get('retry-after') ? ` It asks for ${response.headers.get('retry-after')} s.` : ''}`,
    })
  }
  return { status: response.status, body }
}

type Registered = 'created' | 'exists' | 'revoked'

/** Registers an API key for the account (creating the account on first use). */
async function registerKey(accountSecret: Hex, apiKey: Hex): Promise<Registered> {
  const { status, body } = await api('/v1/account/keys', { method: 'POST', authorization: `Account ${accountSecret}`, body: { key: apiKey } })
  if (status === 201) return 'created'
  if (status === 200) return 'exists'
  const error = typeof body.error === 'string' ? body.error : `HTTP ${status}`
  if (status === 409 && error.includes('revoked')) return 'revoked'
  if (status === 409 && error.includes('at most')) {
    throw new WalletError('KEY_REJECTED', `zxstim-rpc refused a new key: ${error}`, { hint: 'Revoke keys you no longer use.' })
  }
  throw new WalletError('KEY_REJECTED', `zxstim-rpc refused the key: ${error}`)
}

/** Revokes an API key by its hash. False when the account has no such key (revoked already). */
async function revokeKey(accountSecret: Hex, keyHash: Hex): Promise<boolean> {
  const { status, body } = await api(`/v1/account/keys/${keyHash}`, { method: 'DELETE', authorization: `Account ${accountSecret}` })
  if (status === 204) return true
  if (status === 404) return false
  throw new WalletError('KEY_REJECTED', `zxstim-rpc didn't revoke the key: ${typeof body.error === 'string' ? body.error : `HTTP ${status}`}`)
}

/** A key the server doesn't know (revoked, or never registered): sign in again. */
function unknownKey(): WalletError {
  return new WalletError('KEY_REJECTED', "zxstim-rpc doesn't know this device's API key: it was revoked, or never registered", {
    hint: 'Sign in again: `ethnym rpc login`. It registers a new key.',
  })
}

/**
 * The account's credits, from zxstim-rpc. Asking also makes it look for new
 * payments (at most once every 30 s per account) and credit those a few blocks
 * deep, so this is how a payment shows up.
 */
export async function checkCredits(): Promise<CreditsSeen & { address: string; accountId: string }> {
  const account = requireRpcAccount()
  report(`Asking ${hostOf(rpcServerUrl())} for the balance (it looks for new payments first)…`)
  const { status, body } = await api('/v1/account', { method: 'GET', authorization: `Bearer ${account.apiKey}` })
  if (status === 401) throw unknownKey()
  if (status !== 200 || typeof body.credits !== 'number') {
    throw new WalletError('RPC_ERROR', `zxstim-rpc's balance answer wasn't understood (HTTP ${status})`, { retryable: true })
  }
  const now = Date.now()
  rememberCredits(keyHashOf(account.apiKey), body.credits, now)
  return { remaining: body.credits, asOf: new Date(now).toISOString(), address: account.address, accountId: account.accountId }
}

// ── Signing in ───────────────────────────────────────────────────────────────

/** Never far: each skipped key was revoked, which takes a deliberate request. */
const MAX_KEY_SKIPS = 100

/**
 * Derives the wallet's account secret: the wallet signs ACCOUNT_MESSAGE twice
 * (here, never in the agent, which signs only transactions), and the two must
 * match. Needs the wallet's password.
 */
async function accountSecretFor(wallet: Wallet, options: SignerOptions): Promise<Hex> {
  await assertOnline()
  const signer = await walletSigner(wallet, { ...options, noAgent: true })
  report('Signing the zxstim-rpc account message (nothing is sent on-chain)…')
  const signature = await signer.signMessage({ message: ACCOUNT_MESSAGE })
  const again = await signer.signMessage({ message: ACCOUNT_MESSAGE })
  if (canonicalSignature(signature) !== canonicalSignature(again)) {
    throw new WalletError('UNSUPPORTED_WALLET', "This wallet's signatures aren't deterministic, so it can't hold a zxstim-rpc account")
  }
  return accountSecretOf(signature)
}

/** Registers the first key at or after `from` that isn't revoked. */
async function registerFrom(accountSecret: Hex, from: number): Promise<{ keyIndex: number; apiKey: Hex }> {
  for (let k = from; k < from + MAX_KEY_SKIPS; k++) {
    const apiKey = apiKeyOf(accountSecret, k)
    if ((await registerKey(accountSecret, apiKey)) !== 'revoked') return { keyIndex: k, apiKey }
  }
  throw new WalletError('KEY_REJECTED', `The account's next ${MAX_KEY_SKIPS} keys are all revoked`)
}

/**
 * Signs in to zxstim-rpc with a wallet: derives its account (creating it on the
 * server the first time), registers an API key and keeps it here. From then on
 * every chain without a custom RPC uses the paid route, spending its credits.
 */
export async function signIn(wallet: Wallet, options: SignerOptions = {}): Promise<RpcAccountSummary> {
  const accountSecret = await accountSecretFor(wallet, options)
  const accountId = accountIdOf(accountSecret)
  const previous = rpcAccount()
  report(`Registering this device's API key with ${hostOf(rpcServerUrl())}…`)
  const { keyIndex, apiKey } = await registerFrom(accountSecret, previous?.accountId === accountId ? previous.keyIndex : 0)
  const record: RpcAccountRecord = {
    address: getAddress(wallet.address),
    accountId,
    keyIndex,
    apiKey,
    viewKey: viewKeyOf(accountSecret),
    signedInAt: new Date().toISOString(),
  }
  writeDoc('rpc-account', record)
  await addLog({ action: 'rpc.sign-in', text: `Signed in to zxstim-rpc with ${walletLabel(wallet)} (${wallet.address}): RPC calls now spend its credits`, wallets: [wallet] })
  return summarize(record)
}

/** Forgets the account here (the server keeps it and its credits): chains go back to the free tier. */
export async function signOut(): Promise<RpcAccountSummary> {
  const account = requireRpcAccount()
  const summary = await summarize(account)
  writeDoc('rpc-account', null)
  await addLog({ action: 'rpc.sign-out', text: `Signed out of zxstim-rpc (${account.address}'s account): RPC calls use the free tier again` })
  return summary
}

/**
 * Replaces this device's API key: registers the next one and revokes the old,
 * for a key that leaked (it's in every paid URL given to another wallet).
 * Signs with the account's wallet again.
 */
export async function newKey(options: SignerOptions = {}): Promise<RpcAccountSummary & { revoked: string }> {
  const account = requireRpcAccount()
  const wallet = (await loadWallets()).find((w) => w.address.toLowerCase() === account.address.toLowerCase())
  if (!wallet) {
    throw new WalletError('WALLET_NOT_FOUND', `The account's wallet (${account.address}) isn't saved here any more`, {
      hint: 'Import it again, or sign in with another wallet.',
    })
  }
  const accountSecret = await accountSecretFor(wallet, options)
  if (accountIdOf(accountSecret) !== account.accountId) throw new WalletError('INVALID_SECRET', "That signature opens a different account than this device's")
  report(`Registering a new API key with ${hostOf(rpcServerUrl())}…`)
  const { keyIndex, apiKey } = await registerFrom(accountSecret, account.keyIndex + 1)
  const revoked = keyHashOf(account.apiKey)
  report('Revoking the old key…')
  await revokeKey(accountSecret, revoked)
  const record: RpcAccountRecord = { ...account, keyIndex, apiKey }
  writeDoc('rpc-account', record)
  await addLog({ action: 'rpc.new-key', text: `Replaced the zxstim-rpc API key of ${account.address}'s account (revoked ${revoked})`, wallets: [wallet] })
  return { ...(await summarize(record)), revoked }
}
