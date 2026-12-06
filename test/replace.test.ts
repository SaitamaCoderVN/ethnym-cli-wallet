import { afterAll, beforeAll, describe, expect, test } from 'bun:test'
import { z } from 'incur'
import { type Hex, parseEther, parseGwei, zeroAddress } from 'viem'
import { findToken } from '../src/lib/assets'
import { executeDelegation, findDelegate, prepareDelegation } from '../src/lib/delegation'
import { loadLogs } from '../src/lib/logs'
import { setPollingInterval } from '../src/lib/network'
import { minimumReplacementFees, pendingTransactions } from '../src/lib/pending'
import { prepareCancel, prepareSpeedUp } from '../src/lib/replace'
import { executeSend, prepareSend } from '../src/lib/send'
import { addRpc, setLogs, selectRpc } from '../src/lib/settings-store'
import { loadTransactions } from '../src/lib/transactions'
import { importSecretWallet, resolveWallet } from '../src/lib/wallets'
import { ANVIL, ANVIL_KEY_1, ANVIL_PHRASE, errorCode, runCli, useTempHome, VITALIK } from './helpers'
import { mockChain } from './mock-chain'
import { stringMatching } from './matchers'

useTempHome()
beforeAll(() => setPollingInterval(20))
afterAll(() => setPollingInterval(undefined))

const USDC = '0xA0b86991c6218b36c1d19D4a2e9Eb0cE3606eB48'

/** Anvil (ANVIL[0]) on a chain whose transactions wait in a mempool until it mines. */
async function setup() {
  await importSecretWallet({ secret: ANVIL_PHRASE, name: 'Anvil', password: 'pw' })
  process.env.ETHNYM_PASSWORD = 'pw'
  const chain = mockChain({
    mempool: true,
    balances: { [ANVIL[0]]: parseEther('1') },
    tokens: { [USDC]: { name: 'USD Coin', symbol: 'USDC', decimals: 6, balances: { [ANVIL[0]]: 100_000_000n } } },
  })
  // Every lookup goes to the mock chain, not the network.
  await selectRpc((await addRpc({ url: chain.url, chain: 'ethereum' })).id)
  const { wallet } = await resolveWallet()
  const send = async (amount = '0.1', extra: Partial<Parameters<typeof prepareSend>[0]> = {}) =>
    executeSend(await prepareSend({ wallet, chain: 'ethereum', to: VITALIK, asset: { kind: 'native' }, amount, ...extra }), {}, { wait: false })
  return { chain, wallet, send }
}

describe('pending transactions', () => {
  test('a send is pending until mined; then it goes into the history', async () => {
    const { chain, send } = await setup()
    try {
      const sent = await send()
      expect(sent).toMatchObject({ broadcast: true, status: null, replacedBy: null })
      expect(await loadTransactions()).toEqual([])
      const [pending] = await pendingTransactions({ wallet: ANVIL[0] })
      expect(pending).toMatchObject({ chain: 'ethereum', nonce: 0, sender: ANVIL[0], wallet: ANVIL[0], checked: true, latest: { hash: sent.hash, text: `0.1 ETH from Anvil to ${VITALIK}` } })
      chain.mine()
      expect(await pendingTransactions({ wallet: ANVIL[0] })).toEqual([])
      expect(await loadTransactions()).toMatchObject([{ txHash: sent.hash, nativeValue: parseEther('0.1').toString() }])
    } finally {
      await chain.stop()
    }
  })

  test('without the network they are listed, unchecked', async () => {
    const { chain, send } = await setup()
    try {
      await send()
      await chain.stop()
      expect(await pendingTransactions({ wallet: ANVIL[0] })).toMatchObject([{ nonce: 0, checked: false }])
      expect(await pendingTransactions({ wallet: ANVIL[1] })).toEqual([])
    } finally {
      await chain.stop()
    }
  })
})

describe('speeding up', () => {
  test('the same transaction, its nonce, at least 10% more; the history keeps the send, with the new hash', async () => {
    await setLogs(true)
    const { chain, wallet, send } = await setup()
    try {
      const token = await findToken('ethereum', USDC)
      const first = await send('25', { asset: { kind: 'erc20', token } })
      const before = chain.sent[0]!
      const prepared = await prepareSpeedUp({ hash: first.hash })
      expect(prepared.wallet.address).toBe(wallet.address)
      expect(prepared.transaction).toMatchObject({ nonce: 0, to: USDC, data: before.data, value: 0n, gas: before.gas })
      const minimum = minimumReplacementFees({ maxFeePerGas: before.maxFeePerGas, maxPriorityFeePerGas: before.maxPriorityFeePerGas })
      expect(prepared.transaction.maxFeePerGas).toBeGreaterThanOrEqual(minimum.maxFeePerGas)
      expect(prepared.transaction.maxPriorityFeePerGas).toBeGreaterThanOrEqual(minimum.maxPriorityFeePerGas)
      expect(prepared.description[0]).toBe(`Speeds up ${first.hash}: the same transaction again, with its nonce (0) and a higher fee`)
      expect(prepared.description).toContain('Token transfer: 25 USDC (decimals as reported by the caller)')
      const faster = await executeSend(prepared, {}, { wait: false })
      expect(chain.mempoolHashes()).toEqual([faster.hash])

      const [pending] = await pendingTransactions({ wallet: ANVIL[0] })
      expect(pending!.sent.map((e) => e.hash)).toEqual([first.hash, faster.hash])
      chain.mine()
      expect(await pendingTransactions()).toEqual([])
      expect(await loadTransactions()).toMatchObject([{ txHash: faster.hash, type: 'erc20', tokenSymbol: 'USDC', tokenValue: '25000000', to: VITALIK }])
      expect(chain.tokenBalanceOf(USDC, VITALIK)).toBe(25_000_000n)
      expect((await loadLogs())[0]).toMatchObject({ action: 'send.speed-up', text: `Sped up ${first.hash} (25 USDC from Anvil to ${VITALIK}): sent it again with a higher fee (not waited for)` })
    } finally {
      await chain.stop()
    }
  })

  test('again: it outbids the speed-up, not the first', async () => {
    const { chain, send } = await setup()
    try {
      const first = await send()
      const second = await executeSend(await prepareSpeedUp({ hash: first.hash }), {}, { wait: false })
      const third = await prepareSpeedUp({ hash: first.hash })
      const paid = chain.sent[1]!
      expect(third.transaction.maxFeePerGas).toBeGreaterThanOrEqual(minimumReplacementFees({ maxFeePerGas: paid.maxFeePerGas, maxPriorityFeePerGas: paid.maxPriorityFeePerGas }).maxFeePerGas)
      expect(third.description).toContain(`  (It took the place of ${first.hash}.)`)
      expect(third.replaces).toMatchObject({ hash: second.hash, kind: 'speed-up' })
    } finally {
      await chain.stop()
    }
  })

  test('exact fees must outbid it by 10%, and a node that wants more says so', async () => {
    const { chain, send } = await setup()
    try {
      const first = await send()
      const { maxFeePerGas, maxPriorityFeePerGas } = chain.sent[0]!
      expect(await errorCode(prepareSpeedUp({ hash: first.hash, maxFeePerGas, maxPriorityFeePerGas: maxPriorityFeePerGas * 2n }))).toBe('INVALID_INPUT')
      const exact = await prepareSpeedUp({ hash: first.hash, maxFeePerGas: maxFeePerGas * 2n, maxPriorityFeePerGas: maxPriorityFeePerGas * 2n })
      expect(exact.transaction).toMatchObject({ maxFeePerGas: maxFeePerGas * 2n, maxPriorityFeePerGas: maxPriorityFeePerGas * 2n })
      // As if the node wanted more than 10%.
      const cheap = { ...exact, transaction: { ...exact.transaction, maxFeePerGas: maxFeePerGas + 1n, maxPriorityFeePerGas: maxPriorityFeePerGas + 1n } }
      expect(await errorCode(executeSend(cheap, {}, { wait: false }))).toBe('REPLACEMENT_UNDERPRICED')
    } finally {
      await chain.stop()
    }
  })

  test('a send waiting to be mined sees the speed-up take its place', async () => {
    const { chain, wallet } = await setup()
    try {
      const broadcast = Promise.withResolvers<Hex>()
      const waiting = executeSend(await prepareSend({ wallet, chain: 'ethereum', to: VITALIK, asset: { kind: 'native' }, amount: '0.1' }), {}, { onBroadcast: (sent) => broadcast.resolve(sent.hash) })
      const hash = await broadcast.promise
      const faster = await executeSend(await prepareSpeedUp({ hash }), {}, { wait: false })
      chain.mine()
      expect(await waiting).toMatchObject({ hash, status: null, replacedBy: faster.hash })
      expect(await loadTransactions()).toMatchObject([{ txHash: faster.hash }])
      expect(await pendingTransactions()).toEqual([])
    } finally {
      await chain.stop()
    }
  })

  test('only a pending transaction, from a wallet here', async () => {
    const { chain, send } = await setup()
    try {
      const first = await send()
      chain.mine()
      expect(await errorCode(prepareSpeedUp({ hash: first.hash }))).toBe('NOT_PENDING')
      expect(await errorCode(prepareSpeedUp({ hash: `0x${'ab'.repeat(32)}` }))).toBe('NOT_FOUND')
      expect(await errorCode(prepareSpeedUp({ hash: '0x1234' }))).toBe('INVALID_INPUT')
    } finally {
      await chain.stop()
    }
  })
})

describe('cancelling', () => {
  test('0 to itself with the nonce: nothing is sent, and the history stays empty', async () => {
    await setLogs(true)
    const { chain, send } = await setup()
    try {
      const first = await send()
      const prepared = await prepareCancel({ hash: first.hash })
      expect(prepared.transaction).toMatchObject({ nonce: 0, to: ANVIL[0], value: 0n, gas: 21000n })
      expect(prepared.description[0]).toBe(`Cancels ${first.hash}, 0.1 ETH from Anvil to ${VITALIK}: sends 0 ETH from Anvil to itself in its place, with its nonce (0) and a higher fee`)
      const cancel = await executeSend(prepared, {}, { wait: false })
      chain.mine()
      expect(chain.balanceOf(VITALIK)).toBe(0n)
      expect(await pendingTransactions()).toEqual([])
      expect(await loadTransactions()).toEqual([])
      expect((await loadLogs())[0]).toMatchObject({ action: 'send.cancel', txHash: cancel.hash, text: `Cancelled ${first.hash} (0.1 ETH from Anvil to ${VITALIK}): sent 0 ETH from Anvil to itself in its place (not waited for)` })
    } finally {
      await chain.stop()
    }
  })

  test("not a delegation: its signed authorization would stay valid; it can be sped up", async () => {
    const { chain, wallet } = await setup()
    try {
      const sent = await executeDelegation(await prepareDelegation({ wallet, chain: 'ethereum', delegate: findDelegate('calibur') }), {}, { wait: false })
      expect(await pendingTransactions()).toMatchObject([{ latest: { text: stringMatching(/^Delegated Anvil to Calibur .* on Ethereum$/), record: null } }])
      expect(await errorCode(prepareCancel({ hash: sent.hash }))).toBe('UNSAFE_TRANSACTION')
      const faster = await prepareSpeedUp({ hash: sent.hash })
      expect(faster.transaction).toMatchObject({ type: 'eip7702', nonce: 0 })
      await executeSend(faster, {}, { wait: false })
      chain.mine()
      expect(chain.codeOf(ANVIL[0])).toBe('0xef0100000000005c84f8fd50b21cac312528a64437030e')
    } finally {
      await chain.stop()
    }
  })
})

describe('sending something else in its place', () => {
  test('a new send with its nonce and a higher fee; the history has the new one', async () => {
    await setLogs(true)
    const { chain, send, wallet } = await setup()
    try {
      const first = await send('0.1')
      const prepared = await prepareSend({ wallet, chain: 'ethereum', to: ANVIL[2], asset: { kind: 'native' }, amount: '0.2', replace: first.hash })
      expect(prepared.transaction).toMatchObject({ nonce: 0, to: ANVIL[2], value: parseEther('0.2') })
      expect(prepared.description[0]).toBe(`Replaces: ${first.hash} (nonce 0), 0.1 ETH from Anvil to ${VITALIK}`)
      const instead = await executeSend(prepared, {}, { wait: false })
      chain.mine()
      expect(chain.balanceOf(VITALIK)).toBe(0n)
      expect(chain.balanceOf(ANVIL[2])).toBe(parseEther('0.2'))
      // Nothing waited for it: checking finds it mined, and records it.
      expect(await loadTransactions()).toEqual([])
      expect(await pendingTransactions()).toEqual([])
      expect(await loadTransactions()).toMatchObject([{ txHash: instead.hash, to: ANVIL[2] }])
      expect((await loadLogs())[0]).toMatchObject({ action: 'send.replace', text: `Sent 0.2 ETH from Anvil to ${ANVIL[2]} in place of ${first.hash} (0.1 ETH from Anvil to ${VITALIK}) (not waited for)` })
    } finally {
      await chain.stop()
    }
  })

  test('only from the account that sent it', async () => {
    const { chain, send } = await setup()
    try {
      await importSecretWallet({ secret: ANVIL_KEY_1, name: 'Other', password: 'pw' })
      const first = await send()
      const { wallet: other } = await resolveWallet('Other')
      await expect(prepareSend({ wallet: other, chain: 'ethereum', to: VITALIK, asset: { kind: 'native' }, amount: '0', replace: first.hash })).rejects.toMatchObject({
        code: 'INVALID_INPUT',
        message: `${first.hash} was sent by ${ANVIL[0]}, and only the account that sent it can replace it`,
      })
    } finally {
      await chain.stop()
    }
  })
})

describe('the CLI', () => {
  /** What speed-up and cancel print: the replacement's hash, and the rest. */
  const Sent = z.looseObject({ hash: z.string() })

  test('transactions lists pending ones; speed-up and cancel take the only one, or a hash', async () => {
    const { chain, send } = await setup()
    try {
      const first = await send()
      const listed = (await runCli(['transactions'], z.object({ pending: z.unknown(), transactions: z.unknown() }))).data
      expect(listed.pending).toMatchObject([{ hash: first.hash, nonce: 0, chain: 'Ethereum', what: `0.1 ETH from Anvil to ${VITALIK}`, sentWith: [first.hash] }])
      expect(listed.transactions).toEqual([])

      const sped = await runCli(['speed-up', '--yes', '--no-wait'], Sent)
      expect(sped).toMatchObject({ exit: 0, data: { replaces: first.hash, nonce: 0, broadcast: true, status: null } })
      const cancelled = await runCli(['cancel', first.hash, '--yes', '--no-wait'], Sent)
      expect(cancelled.data).toMatchObject({ replaces: sped.data.hash, nonce: 0 })
      expect((await runCli(['send', '0.3', VITALIK, '--replace', first.hash, '--yes', '--no-wait'])).data).toMatchObject({ amount: '0.3', replaces: cancelled.data.hash })
      chain.mine()
      expect(chain.balanceOf(VITALIK)).toBe(parseEther('0.3'))
      expect((await runCli(['transactions'])).data).toMatchObject({ pending: [], transactions: [{ amount: '0.3 ETH' }] })
      expect((await runCli(['speed-up', '--yes'])).data).toMatchObject({ code: 'NOT_FOUND' })
    } finally {
      await chain.stop()
    }
  })

  test('--max-fee and --priority-fee are gwei', async () => {
    const { chain, send } = await setup()
    try {
      const first = await send()
      const { data } = await runCli(['speed-up', first.hash, '--max-fee', '30', '--priority-fee', '3', '--yes', '--no-wait'])
      expect(data).toMatchObject({ maxFee: '30', priorityFee: '3' })
      expect(chain.sent.at(-1)).toMatchObject({ maxFeePerGas: parseGwei('30'), maxPriorityFeePerGas: parseGwei('3'), to: VITALIK })
      expect(chain.sent.at(-1)!.to).not.toBe(zeroAddress)
    } finally {
      await chain.stop()
    }
  })
})
