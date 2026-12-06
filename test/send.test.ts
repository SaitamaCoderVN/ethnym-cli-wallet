import { describe, expect, test } from 'bun:test'
import { z } from 'incur'
import { concatHex, formatEther, parseEther, parseGwei, stringToHex } from 'viem'
import { loadTransactions } from '../src/lib/transactions'
import { agentRequest, unwrap } from '../src/lib/agent/client'
import { serveAgent } from '../src/lib/agent/server'
import { findToken } from '../src/lib/assets'
import { addContact } from '../src/lib/contacts'
import { describeTransaction } from '../src/lib/agent/describe'
import { decodeMessage, encodeMessage, messageSendGas } from '../src/lib/message'
import { loadLogs } from '../src/lib/logs'
import { connect } from '../src/lib/network'
import { type Asset, broadcast, broadcastRaw, executeSend, parseRawTransaction, prepareMessage, prepareRawSend, prepareSend, transferData } from '../src/lib/send'
import { withProgress } from '../src/lib/progress'
import { setLogs, setOfflineMode } from '../src/lib/settings-store'
import { importSecretWallet, resolveWallet } from '../src/lib/wallets'
import { ANVIL, ANVIL_PHRASE, errorCode, runCli, useTempHome, VITALIK, walletError } from './helpers'
import { mockChain } from './mock-chain'
import { arrayContaining, stringContaining } from './matchers'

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

describe('sending', () => {
  test('sends ETH with EIP-1559 fees and records it', async () => {
    const { chain, base } = await setup()
    try {
      const prepared = await prepareSend({ ...base, to: VITALIK, asset: { kind: 'native' }, amount: '0.1' })
      expect(prepared.transaction).toMatchObject({ type: 'eip1559', chainId: 1, nonce: 0, gas: 21000n, value: parseEther('0.1') })
      // Twice the 10 gwei base fee, plus the 1 gwei tip: room for the base fee to rise while it waits.
      expect(prepared.transaction).toMatchObject({ maxFeePerGas: parseGwei('21'), maxPriorityFeePerGas: parseGwei('1') })
      expect(prepared.description).toContain(`To: ${VITALIK}`)
      const result = await executeSend(prepared)
      expect(result).toMatchObject({ broadcast: true, status: 'success', signedWith: 'password' })
      expect(result.explorerUrl).toBe(`https://etherscan.io/tx/${result.hash}`)
      expect(chain.sent[0]).toMatchObject({ from: ANVIL[0], to: VITALIK, value: parseEther('0.1') })
      expect(await loadTransactions()).toMatchObject([{ txHash: result.hash, type: 'native', nativeValue: parseEther('0.1').toString(), to: VITALIK }])
    } finally {
      await chain.stop()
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
        'Reading the nonce…',
        'Signing…',
        'Broadcasting to localhost…',
        'Sent 0x…, waiting for it to be mined (Ns)…',
        'Mined in block N',
      ])
    } finally {
      await chain.stop()
    }
  })

  test('the speed scales the fee', async () => {
    const { chain, base } = await setup()
    try {
      const normal = await prepareSend({ ...base, to: VITALIK, asset: { kind: 'native' }, amount: '0.1' })
      const fast = await prepareSend({ ...base, to: VITALIK, asset: { kind: 'native' }, amount: '0.1', speed: 'fast' })
      expect(fast.transaction.maxPriorityFeePerGas).toBe((normal.transaction.maxPriorityFeePerGas! * 110n) / 100n)
    } finally {
      await chain.stop()
    }
  })

  test('"max" leaves exactly the network fee', async () => {
    const { chain, base } = await setup()
    try {
      const prepared = await prepareSend({ ...base, to: VITALIK, asset: { kind: 'native' }, amount: 'max' })
      const { value, gas, maxFeePerGas } = prepared.transaction
      expect(value! + gas * maxFeePerGas!).toBe(parseEther('1'))
    } finally {
      await chain.stop()
    }
  })

  test('"max" is estimated as a transfer with value, which can cost more than one without', async () => {
    // Sepolia's newer gas rules, to another account: 15,000 without value, 21,000 with.
    const { chain, base } = await setup({ plainCallGas: 15_000 })
    try {
      const prepared = await prepareSend({ ...base, to: VITALIK, asset: { kind: 'native' }, amount: 'max' })
      expect(prepared.transaction.gas).toBe(21_000n)
      expect(await executeSend(prepared)).toMatchObject({ status: 'success' })
    } finally {
      await chain.stop()
    }
  })

  test('refuses more than the balance, and transactions that would revert', async () => {
    const { chain, base } = await setup()
    try {
      expect(await errorCode(prepareSend({ ...base, to: VITALIK, asset: { kind: 'native' }, amount: '2' }))).toBe('INSUFFICIENT_FUNDS')
      expect(await errorCode(prepareSend({ ...base, to: VITALIK, asset: { kind: 'native' }, amount: 'abc' }))).toBe('INVALID_INPUT')
    } finally {
      await chain.stop()
    }
    const reverting = mockChain({ balances: { [ANVIL[0]]: parseEther('1') }, revertOnEstimate: true })
    try {
      expect(await errorCode(prepareSend({ ...base, rpcUrl: reverting.url, to: VITALIK, asset: { kind: 'native' }, amount: '0.1' }))).toBe('TX_REVERTED')
    } finally {
      await reverting.stop()
    }
  })

  test('sends a token, checking its balance', async () => {
    const { chain, base } = await setup()
    try {
      const token = await findToken('ethereum', 'USDC')
      expect(token.address).toBe(USDC)
      expect(await errorCode(prepareSend({ ...base, to: VITALIK, asset: { kind: 'erc20', token }, amount: '101' }))).toBe('INSUFFICIENT_FUNDS')
      const prepared = await prepareSend({ ...base, to: VITALIK, asset: { kind: 'erc20', token }, amount: '25.5' })
      expect(prepared.description).toContain('Token transfer: 25.5 USDC (decimals as reported by the caller)')
      await executeSend(prepared)
      expect((await loadTransactions())[0]).toMatchObject({ type: 'erc20', tokenValue: '25500000', tokenSymbol: 'USDC', tokenDecimals: 6, to: VITALIK })
    } finally {
      await chain.stop()
    }
  })

  test('sends an NFT only if this wallet owns it', async () => {
    const { chain, base } = await setup()
    try {
      expect(await errorCode(prepareSend({ ...base, to: VITALIK, asset: { kind: 'erc721', contract: NOUNS, tokenId: 8n } }))).toBe('NOT_OWNER')
      await executeSend(await prepareSend({ ...base, to: VITALIK, asset: { kind: 'erc721', contract: NOUNS, tokenId: 7n } }))
      expect((await loadTransactions())[0]).toMatchObject({ type: 'erc721', nftId: '7', tokenAddress: NOUNS })
    } finally {
      await chain.stop()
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
      await chain.stop()
    }
  })

  test('offline: signs without the network, then broadcasts from an online machine', async () => {
    const { chain, base } = await setup()
    try {
      await setOfflineMode(true)
      expect(await errorCode(prepareSend({ ...base, to: VITALIK, asset: { kind: 'native' }, amount: '0.1' }))).toBe('INVALID_INPUT')
      expect(await errorCode(prepareSend({ ...base, to: 'vitalik.eth', asset: { kind: 'native' }, amount: '0.1' }))).toBe('OFFLINE')
      const fees = { nonce: 0, gas: 21000n, maxFeePerGas: parseGwei('20'), maxPriorityFeePerGas: parseGwei('1') }
      const signed = await executeSend(await prepareSend({ ...base, to: VITALIK, asset: { kind: 'native' }, amount: '0.1', offline: fees }))
      expect(signed).toMatchObject({ broadcast: false, status: null })
      expect(chain.sent).toHaveLength(0)

      await setOfflineMode(false)
      const sent = await broadcast(signed.signedTransaction, { rpcUrl: chain.url })
      expect(sent).toMatchObject({ hash: signed.hash, from: ANVIL[0], status: 'success' })
      expect((await loadTransactions())[0]).toMatchObject({ txHash: signed.hash, type: 'native' })
    } finally {
      await chain.stop()
    }
  })

  test("a node's refusal comes in its own words, and asking again unchanged won't help", async () => {
    const { chain, base } = await setup({ mempool: true })
    try {
      await setOfflineMode(true)
      const fees = { nonce: 0, gas: 21000n, maxFeePerGas: parseGwei('20'), maxPriorityFeePerGas: parseGwei('1') }
      const signed = await executeSend(await prepareSend({ ...base, to: VITALIK, asset: { kind: 'native' }, amount: '0.1', offline: fees }))
      await setOfflineMode(false)
      await broadcast(signed.signedTransaction, { rpcUrl: chain.url, wait: false })
      // The very transaction again while it waits: the node has it, so it's sent.
      await broadcast(signed.signedTransaction, { rpcUrl: chain.url, wait: false })
      expect(chain.mempoolHashes()).toEqual([signed.hash])
      chain.mine()
      // Again once it's mined: viem says "Missing or invalid parameters"; the node says why.
      const error = await walletError(broadcast(signed.signedTransaction, { rpcUrl: chain.url, wait: false }))
      expect(error).toMatchObject({ code: 'RPC_ERROR', message: `${new URL(chain.url).host} says: nonce too low`, retryable: false })
    } finally {
      await chain.stop()
    }
  })

  test("a transaction on the sender's next nonce that another took first says so, without the higher fee that would replace it", async () => {
    const { chain, base } = await setup({ mempool: true })
    try {
      await setOfflineMode(true)
      const fees = { nonce: 0, gas: 21000n, maxFeePerGas: parseGwei('20'), maxPriorityFeePerGas: parseGwei('1') }
      const theirs = await executeSend(await prepareSend({ ...base, to: VITALIK, asset: { kind: 'native' }, amount: '0.1', offline: fees }))
      const ours = await executeSend(await prepareSend({ ...base, to: VITALIK, asset: { kind: 'native' }, amount: '0.2', offline: fees }))
      await setOfflineMode(false)
      const network = await connect('ethereum', chain.url)
      await broadcastRaw(network, theirs.signedTransaction)
      const error = await walletError(broadcastRaw(network, ours.signedTransaction, { nextNonce: true }))
      expect(error).toMatchObject({ code: 'NONCE_USED', retryable: true })
      expect(error.hint).toContain('Send it again')
      expect(error.hint).not.toContain('fee')
      // With a nonce given on purpose, it's a replacement that doesn't outbid.
      expect(await errorCode(broadcastRaw(network, ours.signedTransaction))).toBe('REPLACEMENT_UNDERPRICED')
      expect(chain.mempoolHashes()).toEqual([theirs.hash])
    } finally {
      await chain.stop()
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
      await chain.stop()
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
      await chain.stop()
    }
  })
})

describe('ethnym send, as an agent', () => {
  /** What ethnym transactions prints: the history. */
  const History = z.object({ transactions: z.unknown() })

  test('needs --yes without a terminal, then sends', async () => {
    const { chain } = await setup()
    try {
      expect((await runCli(['send', '0.1', VITALIK, '--rpc', chain.url])).data).toMatchObject({ code: 'TTY_REQUIRED' })
      const { exit, data } = await runCli(['send', '0.1', VITALIK, '--rpc', chain.url, '--yes'])
      expect(exit).toBe(0)
      expect(data).toMatchObject({ status: 'success', amount: '0.1', symbol: 'ETH', to: VITALIK, from: ANVIL[0] })
      const { data: history } = await runCli(['transactions'], History)
      expect(history.transactions).toMatchObject([{ amount: '0.1 ETH', to: VITALIK, chain: 'Ethereum' }])
    } finally {
      await chain.stop()
    }
  })

  test('ethnym message: 0 ETH with the text, asked for at a terminal, --yes without one', async () => {
    const { chain } = await setup()
    try {
      expect((await runCli(['message', VITALIK, 'gm', '--rpc', chain.url])).data).toMatchObject({ code: 'TTY_REQUIRED' })
      const { exit, data } = await runCli(['message', VITALIK, 'gm', '--rpc', chain.url, '--yes'])
      expect(exit).toBe(0)
      expect(data).toMatchObject({ status: 'success', amount: '0', symbol: 'ETH', to: VITALIK, message: 'gm' })
      expect(chain.sent[0]).toMatchObject({ to: VITALIK, value: 0n, data: stringToHex('gm') })
      expect((await runCli(['transactions'], History)).data.transactions).toMatchObject([{ amount: '0 ETH', message: 'gm' }])
      expect((await runCli(['message', VITALIK, ' ', '--rpc', chain.url, '--yes'])).data).toMatchObject({ code: 'INVALID_INPUT', message: 'Write a message to send' })
    } finally {
      await chain.stop()
    }
  })

  test('--message sends one, and the history shows it', async () => {
    const { chain } = await setup()
    try {
      const { exit, data } = await runCli(['send', '0.1', VITALIK, '--rpc', chain.url, '-m', 'gm', '--yes'])
      expect(exit).toBe(0)
      expect(data).toMatchObject({ status: 'success', message: 'gm' })
      expect(chain.sent[0]!.data).toBe(stringToHex('gm'))
      expect((await runCli(['transactions'], History)).data.transactions).toMatchObject([{ amount: '0.1 ETH', message: 'gm' }])
      expect((await runCli(['send', '0.1', VITALIK, '--rpc', chain.url, '--yes'], z.object({ message: z.unknown() }))).data.message).toBeNull()
      expect((await runCli(['send', '0.1', VITALIK, '--rpc', chain.url, '--message', 'x'.repeat(1025), '--yes'])).data).toMatchObject({
        code: 'INVALID_INPUT',
        message: 'The message is 1025 bytes, and the most is 1024',
      })
    } finally {
      await chain.stop()
    }
  })
})

describe('messages', () => {
  const NOTE = 'Thanks for lunch 🍜'
  const NOTE_HEX = stringToHex(NOTE)
  const RLO = String.fromCharCode(0x202e)

  test('a message is UTF-8 text, at most 1024 bytes, without control or reordering characters', () => {
    expect(encodeMessage(undefined)).toBeUndefined()
    expect(encodeMessage('  ')).toBeUndefined()
    expect(encodeMessage('two\nlines\tand a tab')).toBe(stringToHex('two\nlines\tand a tab'))
    expect(() => encodeMessage(`beep${String.fromCharCode(7)}`)).toThrow('control characters')
    expect(() => encodeMessage(`pay ${RLO}evil`)).toThrow('reorder')
    expect(() => encodeMessage('x'.repeat(1025))).toThrow('1025 bytes')
    expect(encodeMessage('é'.repeat(512))).toBeDefined()
    expect(decodeMessage(NOTE_HEX)).toBe(NOTE)
    expect(decodeMessage('0xff00')).toBeUndefined()
    expect(decodeMessage(stringToHex(`${String.fromCharCode(27)}[31mred`))).toBeUndefined()
    // 21,000 plus 40 a byte: the calldata floor.
    expect(messageSendGas(stringToHex('hi'))).toBe(21_080n)
  })

  test('sends ETH with the message as its data, and keeps it in the history', async () => {
    const { chain, base } = await setup()
    try {
      const prepared = await prepareSend({ ...base, to: VITALIK, asset: { kind: 'native' }, amount: '0.1', message: `  ${NOTE}\n` })
      expect(prepared.message).toBe(NOTE)
      expect(prepared.transaction).toMatchObject({ data: NOTE_HEX, gas: messageSendGas(NOTE_HEX) })
      expect(prepared.description).toEqual(arrayContaining(['Send 0.1 ETH', `To: ${VITALIK}`, `Message: ${JSON.stringify(NOTE)}`]))
      const result = await executeSend(prepared)
      expect(chain.sent[0]).toMatchObject({ to: VITALIK, value: parseEther('0.1'), data: NOTE_HEX })
      expect((await loadTransactions())[0]).toMatchObject({ txHash: result.hash, type: 'native', message: NOTE })
      // A blank message is none.
      expect((await prepareSend({ ...base, to: VITALIK, asset: { kind: 'native' }, amount: '0.1', message: ' ' })).transaction.data).toBeUndefined()
    } finally {
      await chain.stop()
    }
  })

  test('a message on its own is a 0 ETH send, which only costs the fee', async () => {
    const { chain, base } = await setup()
    try {
      await setLogs(true)
      await expect(prepareMessage({ ...base, to: VITALIK, message: '  ' })).rejects.toMatchObject({ code: 'INVALID_INPUT', message: 'Write a message to send' })
      const prepared = await prepareMessage({ ...base, to: VITALIK, message: NOTE })
      expect(prepared.transaction).toMatchObject({ to: VITALIK, value: 0n, data: NOTE_HEX, gas: messageSendGas(NOTE_HEX) })
      expect(prepared.description).toEqual(arrayContaining(['Send 0 ETH', `To: ${VITALIK}`, `Message: ${JSON.stringify(NOTE)}`]))
      const result = await executeSend(prepared)
      expect(chain.balanceOf(VITALIK)).toBe(0n)
      expect((await loadTransactions())[0]).toMatchObject({ txHash: result.hash, type: 'native', nativeValue: '0', message: NOTE })
      expect((await loadLogs())[0]).toMatchObject({ action: 'send', text: `Sent a message from Anvil to ${VITALIK}` })
      // Like any message, not to a contract.
      chain.setCode(VITALIK, '0x6080604052')
      await expect(prepareMessage({ ...base, to: VITALIK, message: NOTE })).rejects.toMatchObject({ code: 'INVALID_INPUT' })
    } finally {
      await chain.stop()
    }
  })

  test('only ETH sends carry a message, not tokens or NFTs', async () => {
    const { chain, base } = await setup()
    try {
      const token = await findToken('ethereum', 'USDC')
      for (const asset of [{ kind: 'erc20', token }, { kind: 'erc721', contract: NOUNS, tokenId: 7n }] as Asset[]) {
        await expect(prepareSend({ ...base, to: VITALIK, asset, amount: '1', message: NOTE })).rejects.toMatchObject({
          code: 'INVALID_INPUT',
          message: 'Only ETH sends carry a message',
        })
      }
      // A blank message is none, so it's fine.
      expect((await prepareSend({ ...base, to: VITALIK, asset: { kind: 'erc20', token }, amount: '1', message: ' ' })).transaction.data).toBe(transferData(VITALIK, 1_000_000n))
    } finally {
      await chain.stop()
    }
  })

  test("messages don't go to contracts, or to accounts delegating to one", async () => {
    const { chain, base } = await setup()
    try {
      chain.setCode(VITALIK, '0x6080604052')
      const send = () => prepareSend({ ...base, to: VITALIK, asset: { kind: 'native' }, amount: '0.1', message: NOTE })
      await expect(send()).rejects.toMatchObject({ code: 'INVALID_INPUT', message: `${VITALIK} is a contract, which would read the message as a call` })
      // Without a message, a send to a contract is as before.
      expect((await prepareSend({ ...base, to: VITALIK, asset: { kind: 'native' }, amount: '0.1' })).transaction.data).toBeUndefined()
      chain.setCode(VITALIK, concatHex(['0xef0100', USDC]))
      await expect(send()).rejects.toMatchObject({ message: stringContaining('EIP-7702') })
    } finally {
      await chain.stop()
    }
  })

  test('offline: the gas limit must cover the message, and the recipient goes unchecked; broadcasting records it', async () => {
    const { chain, base } = await setup()
    try {
      await setOfflineMode(true)
      const fees = { nonce: 0, gas: 21000n, maxFeePerGas: parseGwei('20'), maxPriorityFeePerGas: parseGwei('1') }
      const input = { ...base, to: VITALIK, asset: { kind: 'native' } as const, amount: '0.1', message: NOTE }
      await expect(prepareSend({ ...input, offline: fees })).rejects.toMatchObject({
        code: 'INVALID_INPUT',
        message: `With this message, the gas limit must be at least ${messageSendGas(NOTE_HEX)}`,
      })
      const prepared = await prepareSend({ ...input, offline: { ...fees, gas: messageSendGas(NOTE_HEX) } })
      expect(prepared.description.at(-1)).toContain(`can't check that ${VITALIK} isn't a contract`)
      const signed = await executeSend(prepared)
      await setOfflineMode(false)
      await broadcast(signed.signedTransaction, { rpcUrl: chain.url })
      expect((await loadTransactions())[0]).toMatchObject({ txHash: signed.hash, type: 'native', message: NOTE })
    } finally {
      await chain.stop()
    }
  })

  test('the agent and every review read the message from the transaction itself', () => {
    expect(describeTransaction({ chainId: 1, to: VITALIK, value: parseEther('0.1'), data: NOTE_HEX })).toEqual([
      'Network: Ethereum (chain 1)',
      'Send 0.1 ETH',
      `To: ${VITALIK}`,
      `Message: ${JSON.stringify(NOTE)}`,
    ])
    // Bytes after a transfer are flagged, text or not (before, they went unmentioned).
    const hidden = concatHex([transferData(VITALIK, 1n), '0xdeadbeef'])
    expect(describeTransaction({ chainId: 1, to: USDC, value: 0n, data: hidden })).toContain('WARNING: 4 more bytes after the transfer, which the token contract gets too: 0xdeadbeef…')
    expect(describeTransaction({ chainId: 1, to: USDC, value: 0n, data: concatHex([transferData(VITALIK, 1n), stringToHex('hi')]) })).toContain(
      'WARNING: 2 more bytes after the transfer, which the token contract gets too: 0x6869…',
    )
    // Text that could read differently from what it is isn't shown as a message.
    expect(describeTransaction({ chainId: 1, to: VITALIK, value: 0n, data: stringToHex(`pay ${RLO}evil`) }).join('\n')).toContain('Contract call to')
  })
})
