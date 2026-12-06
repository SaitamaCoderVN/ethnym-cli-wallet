import { describe, expect, test } from 'bun:test'
import { z } from 'incur'
import { parseEther } from 'viem'
import { mnemonicToAccount } from 'viem/accounts'
import { accountActivity, openAccounts, parseTemplate, templateName, templatePaths } from '../src/lib/accounts'
import { importSecretWallet, loadWallets, resolveWallet, walletAccounts } from '../src/lib/wallets'
import { ANVIL, ANVIL_KEY_1, ANVIL_PHRASE, runCli, useTempHome } from './helpers'
import { mockChain } from './mock-chain'
import { objectContaining } from './matchers'

useTempHome()

const at = (path: string) => mnemonicToAccount(ANVIL_PHRASE, { path: path as `m/44'/60'/${string}` }).address

async function anvil() {
  await importSecretWallet({ secret: ANVIL_PHRASE, name: 'Anvil', password: 'pw' })
  return (await resolveWallet()).wallet
}

/** runCli, with the wallet's password in ETHNYM_PASSWORD. */
async function run(argv: string[]): Promise<{ code: number; out: unknown }>
async function run<T>(argv: string[], schema: z.ZodType<T>): Promise<{ code: number; out: T }>
async function run(argv: string[], schema: z.ZodType = z.unknown()): Promise<{ code: number; out: unknown }> {
  process.env.ETHNYM_PASSWORD = 'pw'
  try {
    const { exit, data } = await runCli(argv, schema)
    return { code: exit, out: data }
  } finally {
    delete process.env.ETHNYM_PASSWORD
  }
}

/** What add-account prints: the accounts it added. */
const Added = z.looseObject({ added: z.array(z.looseObject({ label: z.string() })) })

describe('derivation paths', () => {
  test('--path takes a scheme, a template with {n}, or one full path', () => {
    expect(parseTemplate()).toBe("m/44'/60'/0'/0/{n}")
    expect(parseTemplate('ledger-live')).toBe("m/44'/60'/{n}'/0/0")
    expect(parseTemplate("m/44'/60'/1'/0/{n}")).toBe("m/44'/60'/1'/0/{n}")
    expect(() => parseTemplate('m/44/x')).toThrow(objectContaining({ code: 'INVALID_INPUT' }))
    expect(templateName("m/44'/60'/0'/{n}")).toBe('Ledger legacy')
    expect(templateName("m/44'/60'/1'/0/{n}")).toBe('Custom')
    expect(templatePaths("m/44'/60'/{n}'/0/0", 2, 2)).toEqual(["m/44'/60'/2'/0/0", "m/44'/60'/3'/0/0"])
    expect(templatePaths("m/44'/60'/0'/0/9", 2, 5)).toEqual(["m/44'/60'/0'/0/9"])
  })
})

describe('the account browser', () => {
  test('pages any path, marks saved accounts, and saves the picked ones', async () => {
    const wallet = await anvil()
    const browser = await openAccounts(wallet, 'pw')
    const page = await browser.page("m/44'/60'/0'/0/{n}", 0, 3)
    expect(page.map((r) => r.address)).toEqual([...ANVIL])
    expect(page.map((r) => r.label)).toEqual(['Anvil', 'Anvil · Account 2', 'Anvil · Account 3'])
    expect(page.map((r) => r.saved)).toEqual(['Anvil', null, null])

    const live = await browser.page("m/44'/60'/{n}'/0/0", 5, 2)
    expect(live.map((r) => [r.index, r.path, r.label])).toEqual([
      [5, "m/44'/60'/5'/0/0", 'Anvil · Ledger Live 6'],
      [6, "m/44'/60'/6'/0/0", 'Anvil · Ledger Live 7'],
    ])
    expect(live[0]!.address).toBe(at("m/44'/60'/5'/0/0"))

    const added = await browser.save(["m/44'/60'/5'/0/0", "m/44'/60'/0'/3", "m/44'/60'/0'/0/1"])
    expect(added.map((a) => a.label)).toEqual(['Anvil · Ledger Live 6', 'Anvil · Ledger legacy 4', 'Anvil · Account 2'])
    expect(added.at(-1)?.selected).toBe(true)
    // Saved accounts are skipped, not saved twice.
    expect(await browser.save(["m/44'/60'/5'/0/0"])).toEqual([])
    expect((await browser.page("m/44'/60'/{n}'/0/0", 5, 1))[0]!.saved).toBe('Anvil · Ledger Live 6')

    // Accounts list standard first, then Ledger Live, then Ledger legacy.
    expect(walletAccounts(wallet, await loadWallets()).map((w) => w.meta && 'path' in w.meta && w.meta.path)).toEqual([
      "m/44'/60'/0'/0/0",
      "m/44'/60'/0'/0/1",
      "m/44'/60'/5'/0/0",
      "m/44'/60'/0'/3",
    ])

    // The next free accounts skip saved ones.
    expect((await browser.nextFree("m/44'/60'/0'/0/{n}", 2)).map((r) => r.index)).toEqual([2, 3])
    browser.close()
    await expect(browser.page("m/44'/60'/0'/0/{n}", 0, 1)).rejects.toThrow(/closed/)
  })

  test('a wrong password, a private key and a session wallet are refused', async () => {
    const wallet = await anvil()
    await expect(openAccounts(wallet, 'nope')).rejects.toMatchObject({ code: 'WRONG_PASSWORD' })
    await importSecretWallet({ secret: ANVIL_KEY_1, name: 'Key', password: 'pw' })
    const { wallet: key } = await resolveWallet('Key')
    await expect(openAccounts(key, 'pw')).rejects.toMatchObject({ code: 'UNSUPPORTED_WALLET' })
  })

  test('balances and transaction counts, in one batch', async () => {
    const chain = mockChain({ balances: { [ANVIL[0]]: parseEther('1.5') } })
    try {
      const found = await accountActivity([ANVIL[0], ANVIL[1]], 'ethereum', chain.url)
      expect(found.map((f) => [f.balance, f.symbol, f.transactions])).toEqual([
        ['1.5', 'ETH', 0],
        ['0', 'ETH', 0],
      ])
    } finally {
      await chain.stop()
    }
  })
})

describe('ethnym wallet derive and add-account', () => {
  test('derive lists accounts without touching the network', async () => {
    await anvil()
    const { code, out } = await run(['wallet', 'derive', '--path', 'ledger-legacy', '--from', '2', '--count', '2', '--no-balances'], z.looseObject({ accounts: z.array(z.unknown()) }))
    expect(code).toBe(0)
    expect(out).toMatchObject({ path: "m/44'/60'/0'/{n}", scheme: 'Ledger legacy', chain: null })
    expect(out.accounts).toEqual([
      { index: 2, path: "m/44'/60'/0'/2", address: at("m/44'/60'/0'/2"), label: 'Anvil · Ledger legacy 3', saved: null, balance: null, transactions: null },
      { index: 3, path: "m/44'/60'/0'/3", address: at("m/44'/60'/0'/3"), label: 'Anvil · Ledger legacy 4', saved: null, balance: null, transactions: null },
    ])
  })

  test('add-account: the next one, several, by number, on any path', async () => {
    await anvil()
    const next = await run(['wallet', 'add-account'], Added)
    expect(next.out).toMatchObject({ label: 'Anvil · Account 2', address: ANVIL[1], selected: true })
    expect(next.out.added).toHaveLength(1)

    const three = await run(['wallet', 'add-account', 'Anvil', '--path', 'ledger-live', '--count', '3'], Added)
    // Ledger Live's first account is the standard first account, already saved.
    expect(three.out.added.map((a) => a.label)).toEqual(['Anvil · Ledger Live 2', 'Anvil · Ledger Live 3', 'Anvil · Ledger Live 4'])

    const picked = await run(['wallet', 'add-account', 'Anvil', '--path', "m/44'/60'/1'/0/{n}", '--index', '7'])
    expect(picked.out).toMatchObject({ label: "Anvil · m/44'/60'/1'/0/7", path: "m/44'/60'/1'/0/7", address: at("m/44'/60'/1'/0/7") })

    const again = await run(['wallet', 'add-account', 'Anvil', '--path', "m/44'/60'/1'/0/7"])
    expect(again.code).not.toBe(0)
    expect(again.out).toMatchObject({ code: 'DUPLICATE' })
  })
})
