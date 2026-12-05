import { describe, expect, test } from 'bun:test'
import { formatEther, parseEther, parseGwei } from 'viem'
import cli from '../src/cli'
import { loadTransactions } from '../src/lib/transactions'
import { agentRequest, unwrap } from '../src/lib/agent/client'
import { serveAgent } from '../src/lib/agent/server'
import { findToken } from '../src/lib/assets'
import { addContact } from '../src/lib/contacts'
import { broadcast, executeSend, parseRawTransaction, prepareRawSend, prepareSend } from '../src/lib/send'
import { withProgress } from '../src/lib/progress'
import { setOfflineMode } from '../src/lib/settings-store'
import { importSecretWallet, resolveWallet } from '../src/lib/wallets'
import { ANVIL, ANVIL_PHRASE, useTempHome, VITALIK } from './helpers'
import { mockChain } from './mock-chain'

useTempHome()

const USDC = '0xA0b86991c6218b36c1d19D4a2e9Eb0cE3606eB48'
const NOUNS = '0x9C8fF314C9Bc7F6e59A9d9225Fb22946427eDC03'

async function setup(extra: Parameters<typeof mockChain>[0] = {}) {
  await importSecretWallet({ secret: ANVIL_PHRASE, name: 'Anvil', password: 'pw' })
  process.env.ETHNYM_PASSWORD = 'pw'
  const chain = mockChain({
    balances: { [ANVIL[0]]: parseEther('1') },
    tokens: { [USDC]: { name: 'USD Coin', symbol: 'USDC', decimals: 6, balances: { [ANVIL[0]]: 100_000_000n } } },
    nfts: { [NOUNS]: { name: 'Nouns', symbol: 'NOUN', owners: { '7': ANVIL[0], '8': VITALIK } } },
    ...extra,
  })
  const { wallet } = await resolveWallet()
  return { chain, wallet, base: { wallet, chain: 'ethereum' as const, rpcUrl: chain.url } }
}

async function code(promise: Promise<unknown>) {
  return promise.then(
    () => 'no error',
    (e) => e.code ?? String(e),
  )
}

describe('sending', () => {
  test('sends ETH with EIP-1559 fees and records it', async () => {
    const { chain, base } = await setup()
    try {
      const prepared = await prepareSend({ ...base, to: VITALIK, asset: { kind: 'native' }, amount: '0.1' })
      expect(prepared.transaction).toMatchObject({ type: 'eip1559', chainId: 1, nonce: 0, gas: 21000n, value: parseEther('0.1') })
      expect(prepared.description).toContain(`To: ${VITALIK}`)
      const result = await executeSend(prepared)
      expect(result).toMatchObject({ broadcast: true, status: 'success', signedWith: 'password' })
      expect(result.explorerUrl).toBe(`https://etherscan.io/tx/${result.hash}`)
      expect(chain.sent[0]).toMatchObject({ from: ANVIL[0], to: VITALIK, value: parseEther('0.1') })
      expect(await loadTransactions()).toMatchObject([{ txHash: result.hash, type: 'native', nativeValue: parseEther('0.1').toString(), to: VITALIK }])
    } finally {
      chain.stop()
    }
  })

  test('reports each step, so a loader always says what is happening', async () => {
    const { chain, base } = await setup()
    const messages: string[] = []
    try {
      await withProgress(
        (m) => messages.push(m),
        async () => executeSend(await prepareSend({ ...base, to: VITALIK, asset: { kind: 'native' }, amount: '0.1' })),
      )
      const steps = messages.map((m) => m.replace(/\(\d+s\)/, '(Ns)').replace(/0x[0-9a-f]{8}…/, '0x…').replace(/block \d+/, 'block N').replace(/localhost:\d+/, 'localhost'))
      expect([...new Set(steps)]).toEqual([
        'Connecting to localhost (Ethereum)…',
        'Reading network fees, the nonce and your balance…',
        'Estimating gas…',
        "Decrypting Anvil's keystore…",
        'Signing…',
        'Broadcasting to localhost…',
        'Sent 0x…, waiting for it to be mined (Ns)…',
        'Mined in block N',
      ])
    } finally {
      chain.stop()
    }
  })

  test('the speed scales the fee', async () => {
    const { chain, base } = await setup()
    try {
      const normal = await prepareSend({ ...base, to: VITALIK, asset: { kind: 'native' }, amount: '0.1' })
      const fast = await prepareSend({ ...base, to: VITALIK, asset: { kind: 'native' }, amount: '0.1', speed: 'fast' })
      expect(fast.transaction.maxPriorityFeePerGas).toBe((normal.transaction.maxPriorityFeePerGas! * 110n) / 100n)
    } finally {
      chain.stop()
    }
  })

  test('"max" leaves exactly the network fee', async () => {
    const { chain, base } = await setup()
    try {
      const prepared = await prepareSend({ ...base, to: VITALIK, asset: { kind: 'native' }, amount: 'max' })
      const { value, gas, maxFeePerGas } = prepared.transaction
      expect(value! + gas * maxFeePerGas!).toBe(parseEther('1'))
    } finally {
      chain.stop()
    }
  })

  test('refuses more than the balance, and transactions that would revert', async () => {
    const { chain, base } = await setup()
    try {
      expect(await code(prepareSend({ ...base, to: VITALIK, asset: { kind: 'native' }, amount: '2' }))).toBe('INSUFFICIENT_FUNDS')
      expect(await code(prepareSend({ ...base, to: VITALIK, asset: { kind: 'native' }, amount: 'abc' }))).toBe('INVALID_INPUT')
    } finally {
      chain.stop()
    }
    const reverting = mockChain({ balances: { [ANVIL[0]]: parseEther('1') }, revertOnEstimate: true })
    try {
      expect(await code(prepareSend({ ...base, rpcUrl: reverting.url, to: VITALIK, asset: { kind: 'native' }, amount: '0.1' }))).toBe('TX_REVERTED')
    } finally {
      reverting.stop()
    }
  })

  test('sends a token, checking its balance', async () => {
    const { chain, base } = await setup()
    try {
      const token = await findToken('ethereum', 'USDC')
      expect(token.address).toBe(USDC)
      expect(await code(prepareSend({ ...base, to: VITALIK, asset: { kind: 'erc20', token }, amount: '101' }))).toBe('INSUFFICIENT_FUNDS')
      const prepared = await prepareSend({ ...base, to: VITALIK, asset: { kind: 'erc20', token }, amount: '25.5' })
      expect(prepared.description).toContain('Token transfer: 25.5 USDC (decimals as reported by the caller)')
      await executeSend(prepared)
      expect((await loadTransactions())[0]).toMatchObject({ type: 'erc20', tokenValue: '25500000', tokenSymbol: 'USDC', tokenDecimals: 6, to: VITALIK })
    } finally {
      chain.stop()
    }
  })

  test('sends an NFT only if this wallet owns it', async () => {
    const { chain, base } = await setup()
    try {
      expect(await code(prepareSend({ ...base, to: VITALIK, asset: { kind: 'erc721', contract: NOUNS, tokenId: 8n } }))).toBe('NOT_OWNER')
      await executeSend(await prepareSend({ ...base, to: VITALIK, asset: { kind: 'erc721', contract: NOUNS, tokenId: 7n } }))
      expect((await loadTransactions())[0]).toMatchObject({ type: 'erc721', nftId: '7', tokenAddress: NOUNS })
    } finally {
      chain.stop()
    }
  })

  test('sends to wallet labels and contact names', async () => {
    const { chain, base, wallet } = await setup()
    try {
      await addContact({ name: 'vitalik', address: VITALIK })
      expect((await prepareSend({ ...base, to: 'Vitalik', asset: { kind: 'native' }, amount: '0.1' })).recipient.address).toBe(VITALIK)
      expect((await prepareSend({ ...base, to: 'anvil', asset: { kind: 'native' }, amount: '0.1' })).recipient.address).toBe(
        wallet.address as `0x${string}`,
      )
    } finally {
      chain.stop()
    }
  })

  test('offline: signs without the network, then broadcasts from an online machine', async () => {
    const { chain, base } = await setup()
    try {
      await setOfflineMode(true)
      expect(await code(prepareSend({ ...base, to: VITALIK, asset: { kind: 'native' }, amount: '0.1' }))).toBe('INVALID_INPUT')
      expect(await code(prepareSend({ ...base, to: 'vitalik.eth', asset: { kind: 'native' }, amount: '0.1' }))).toBe('OFFLINE')
      const fees = { nonce: 0, gas: 21000n, maxFeePerGas: parseGwei('20'), maxPriorityFeePerGas: parseGwei('1') }
      const signed = await executeSend(await prepareSend({ ...base, to: VITALIK, asset: { kind: 'native' }, amount: '0.1', offline: fees }))
      expect(signed).toMatchObject({ broadcast: false, status: null })
      expect(chain.sent).toHaveLength(0)

      await setOfflineMode(false)
      const sent = await broadcast(signed.signedTransaction, { rpcUrl: chain.url })
      expect(sent).toMatchObject({ hash: signed.hash, from: ANVIL[0], status: 'success' })
      expect((await loadTransactions())[0]).toMatchObject({ txHash: signed.hash, type: 'native' })
    } finally {
      chain.stop()
    }
  })

  test('raw JSON transactions are filled in, signed and sent, but not recorded', async () => {
    const { chain, wallet } = await setup()
    try {
      expect(() => parseRawTransaction('{"to":"0x"}')).toThrow(/chainId/)
      const raw = parseRawTransaction(JSON.stringify({ to: VITALIK, chainId: 1, value: '0x16345785d8a0000' }))
      const prepared = await prepareRawSend(wallet, raw, chain.url)
      expect(formatEther(prepared.transaction.value!)).toBe('0.1')
      await executeSend(prepared, {}, { record: false })
      expect(chain.sent).toHaveLength(1)
      expect(await loadTransactions()).toEqual([])
    } finally {
      chain.stop()
    }
  })

  test.skipIf(process.platform === 'win32')('signs through the ethnym agent when it holds the wallet', async () => {
    const { chain, base, wallet } = await setup()
    const { accountPrivateKey } = await import('../src/lib/account-key')
    await serveAgent()
    unwrap(await agentRequest({ type: 'add', address: ANVIL[0], label: 'Anvil', privateKey: await accountPrivateKey(wallet, 'pw'), lifetimeSeconds: null, confirm: false }))
    delete process.env.ETHNYM_PASSWORD
    try {
      const result = await executeSend(await prepareSend({ ...base, to: VITALIK, asset: { kind: 'native' }, amount: '0.1' }))
      expect(result).toMatchObject({ signedWith: 'agent', status: 'success' })
    } finally {
      await agentRequest({ type: 'remove-all' })
      chain.stop()
    }
  })
})

describe('ethnym send, as an agent', () => {
  async function run(argv: string[]) {
    let stdout = ''
    let exit = 0
    await cli.serve([...argv, '--json'], { stdout: (s) => (stdout += s), exit: (c) => (exit = c) })
    return { exit, data: JSON.parse(stdout) }
  }

  test('needs --yes without a terminal, then sends', async () => {
    const { chain } = await setup()
    try {
      expect((await run(['send', '0.1', VITALIK, '--rpc', chain.url])).data).toMatchObject({ code: 'TTY_REQUIRED' })
      const { exit, data } = await run(['send', '0.1', VITALIK, '--rpc', chain.url, '--yes'])
      expect(exit).toBe(0)
      expect(data).toMatchObject({ status: 'success', amount: '0.1', symbol: 'ETH', to: VITALIK, from: ANVIL[0] })
      const { data: history } = await run(['transactions'])
      expect(history.transactions).toMatchObject([{ amount: '0.1 ETH', to: VITALIK, chain: 'Ethereum' }])
    } finally {
      chain.stop()
    }
  })
})
