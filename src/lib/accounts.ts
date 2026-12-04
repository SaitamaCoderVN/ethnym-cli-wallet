import { type Address, formatUnits } from 'viem'
import { accountRecord, canAddAccounts, phraseAccounts, revealWalletSecret } from '@/lib/ethnym-wallet'
import {
  DERIVATION_SCHEMES,
  type DerivationScheme,
  derivationTemplate,
  isPasskeyWallet,
  pathLabel,
  templatePath,
  walletLabel,
} from '@/lib/wallet-meta'
import type { Wallet } from '@/types/wallet'
import { type ChainName, chains } from './chains'
import { WalletError } from './errors'
import { connect, rpc } from './network'
import { report, reportBeforeBlocking } from './progress'
import { loadWallets, saveAccountRecords, type WalletSummary, withWalletErrors } from './wallets'

// Spawning more wallets from one secret phrase: browse its accounts on a
// derivation path (the standard one, Ledger's, or one the user types), see
// which are in use and which are saved, and save the ones picked. The phrase is
// decrypted once and kept in memory while browsing, until close().

export const SCHEME_IDS = Object.keys(DERIVATION_SCHEMES) as DerivationScheme[]

/** The template for --path and the UI's path field: a scheme's id, a path with {n}, or a full path. Standard by default. */
export function parseTemplate(text?: string): string {
  if (!text?.trim()) return DERIVATION_SCHEMES.standard.template
  const template = derivationTemplate(text)
  if (!template) {
    throw new WalletError('INVALID_INPUT', `"${text}" isn't a derivation path`, {
      hint: `Use ${SCHEME_IDS.join(', ')}, or a path like m/44'/60'/0'/0/{n}, with {n} where the account number goes.`,
    })
  }
  return template
}

/** What to call a template: its scheme's name, or "Custom". */
export function templateName(template: string): string {
  return SCHEME_IDS.map((id) => DERIVATION_SCHEMES[id]).find((s) => s.template === template)?.name ?? 'Custom'
}

export type AccountRow = {
  /** The account number on the path, the {n}. 0 is the first. */
  index: number
  path: string
  address: Address
  /** What a saved record of it is called: "Main · Account 2". */
  label: string
  /** The label of the record already on this device with this address, if any. */
  saved: string | null
}

export type AccountBrowser = {
  wallet: Wallet
  /** Accounts `start` to `start + count - 1` on `template`. A template without {n} is one account. */
  page(template: string, start: number, count: number): Promise<AccountRow[]>
  /** The first `count` accounts on `template` that aren't saved yet, in order. */
  nextFree(template: string, count: number): Promise<AccountRow[]>
  /** Saves the accounts on `paths` that aren't saved yet, and selects the last one. */
  save(paths: string[]): Promise<WalletSummary[]>
  /** Drops the phrase. */
  close(): void
}

/** How far nextFree() looks before giving up. */
const SEARCH_LIMIT = 10_000

/** Opens a saved secret-phrase wallet for browsing and saving its accounts. */
export async function openAccounts(wallet: Wallet, password: string): Promise<AccountBrowser> {
  if (isPasskeyWallet(wallet)) {
    throw new WalletError('PASSKEY_UNSUPPORTED', `${walletLabel(wallet)} is a passkey wallet: add its accounts in the web wallet`)
  }
  if (!canAddAccounts(wallet)) {
    throw new WalletError('UNSUPPORTED_WALLET', `${walletLabel(wallet)} has no more accounts to save`, {
      hint: 'Only a saved secret phrase does: not a private key, a hidden wallet or a Shamir wallet.',
    })
  }
  await reportBeforeBlocking(`Decrypting ${walletLabel(wallet)}…`)
  const secret = await withWalletErrors(() => revealWalletSecret(wallet, password))
  if (secret.type !== 'secret-phrase') throw new WalletError('UNSUPPORTED_WALLET', 'Only a secret phrase has more accounts')
  let phrase: string | undefined = secret.phrase

  const derive = (template: string, start: number, count: number) => {
    if (phrase === undefined) throw new Error('The account browser was closed')
    const current = phrase
    return withWalletErrors(() => phraseAccounts(current, '', template, start, count))
  }
  const page = async (template: string, start: number, count: number): Promise<AccountRow[]> => {
    const rows = derive(template, start, count)
    const saved = new Map((await loadWallets()).map((w) => [w.address.toLowerCase(), walletLabel(w)]))
    return rows.map((row) => {
      const suffix = pathLabel(row.path)
      return { ...row, label: suffix ? `${wallet.name} · ${suffix}` : wallet.name, saved: saved.get(row.address.toLowerCase()) ?? null }
    })
  }

  return {
    wallet,
    page,
    async nextFree(template, count) {
      if (!template.includes('{n}')) return (await page(template, 0, 1)).filter((row) => !row.saved)
      const free: AccountRow[] = []
      for (let start = 0; free.length < count && start < SEARCH_LIMIT; start += 50) {
        free.push(...(await page(template, start, 50)).filter((row) => !row.saved))
      }
      return free.slice(0, count)
    },
    async save(paths) {
      const records = paths.map((path) => {
        const [account] = derive(path, 0, 1)
        return withWalletErrors(() => accountRecord(wallet, path, account!.address))
      })
      return saveAccountRecords(records)
    },
    close() {
      phrase = undefined
    },
  }
}

/** The paths of accounts `start` to `start + count - 1` on a template. */
export function templatePaths(template: string, start: number, count: number): string[] {
  if (!template.includes('{n}')) return [template]
  return Array.from({ length: count }, (_, i) => withWalletErrors(() => templatePath(template, start + i)))
}

export type AccountActivity = {
  address: Address
  /** Decimal string in the native unit. */
  balance: string
  wei: string
  symbol: string
  /** Transactions sent from it: more than 0 means it has been used. */
  transactions: number
}

/** Balances and transaction counts on a chain, for spotting accounts in use. One batched request. */
export async function accountActivity(addresses: Address[], chain: ChainName, rpcUrl?: string): Promise<AccountActivity[]> {
  const network = await connect(chain, rpcUrl)
  const { symbol, decimals } = chains[chain].nativeCurrency
  report(`Reading ${addresses.length} balances and transaction counts on ${chains[chain].name}…`)
  return rpc(() =>
    Promise.all(
      addresses.map(async (address) => {
        const [wei, transactions] = await Promise.all([
          network.client.getBalance({ address }),
          network.client.getTransactionCount({ address }),
        ])
        return { address, balance: formatUnits(wei, decimals), wei: wei.toString(), symbol, transactions }
      }),
    ),
  )
}
