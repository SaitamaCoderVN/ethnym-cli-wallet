import { describe, expect, test } from 'bun:test'
import { z } from 'incur'
import { createPublicClient, formatEther, http, parseEther, type Address, type Hex } from 'viem'
import { privateKeyToAccount } from 'viem/accounts'
import { agentRequest, unwrap } from '../src/lib/agent/client'
import { serveAgent } from '../src/lib/agent/server'
import { type Batch, batchToJson, decodeExecute, executeData } from '../src/lib/batch'
import { DELEGATES } from '../src/lib/delegates'
import { executeDelegation, findDelegate, prepareDelegation } from '../src/lib/delegation'
import { loadLogs } from '../src/lib/logs'
import { executeSend, prepareSend } from '../src/lib/send'
import { setLogs, setOfflineMode } from '../src/lib/settings-store'
import { importSecretWallet, resolveWallet } from '../src/lib/wallets'
import { ANVIL, ANVIL_KEY_1, ANVIL_PHRASE, runCli, useTempHome, VITALIK } from './helpers'
import { mockChain } from './mock-chain'
import { stringContaining } from './matchers'

useTempHome()

const USDC = '0xA0b86991c6218b36c1d19D4a2e9Eb0cE3606eB48'
const [SIMPLE, CALIBUR, AMBIRE] = DELEGATES.map((d) => d.address) as [Address, Address, Address]
const designator = (contract: string): Hex => `0xef0100${contract.slice(2).toLowerCase()}`
const STRANGER = ANVIL[2]

/** Asks the running agent to sign a batch for ANVIL[0]. */
const ask = (b: Batch) => agentRequest({ type: 'sign-batch', address: ANVIL[0], batch: batchToJson(b) })

/** Anvil (ANVIL[0], selected) sends; Gas (ANVIL[1]) is the gas station. */
async function setup({ sender = parseEther('0.5'), gas = parseEther('1'), station = true } = {}) {
  await importSecretWallet({ secret: ANVIL_PHRASE, name: 'Anvil', password: 'pw' })
  await importSecretWallet({ secret: ANVIL_KEY_1, name: 'Gas', password: 'pw' })
  process.env.ETHNYM_PASSWORD = 'pw'
  const chain = mockChain({
    balances: { [ANVIL[0]]: sender, [ANVIL[1]]: gas },
    tokens: { [USDC]: { name: 'USD Coin', symbol: 'USDC', decimals: 6, balances: { [ANVIL[0]]: 100_000_000n } } },
  })
  if (station) await runCli(['settings', 'gas-station', 'Gas'])
  const { wallet } = await resolveWallet('Anvil')
  return { chain, wallet }
}

describe('the setting', () => {
  test('none, then a saved wallet, shown in settings, then off', async () => {
    await setup({ station: false })
    expect((await runCli(['settings', 'gas-station'])).data).toEqual({ gasStation: null })
    expect((await runCli(['settings', 'gas-station', 'Gas'])).data).toEqual({ gasStation: { address: ANVIL[1], label: 'Gas' } })
    expect((await runCli(['settings', 'show'], z.object({ gasStation: z.unknown() }))).data.gasStation).toEqual({ address: ANVIL[1], label: 'Gas' })
    expect((await runCli(['settings', 'gas-station', 'Nobody'])).data).toMatchObject({ code: 'WALLET_NOT_FOUND' })
    expect((await runCli(['settings', 'gas-station', '--off'])).data).toEqual({ gasStation: null })
  })
})

describe('delegating, paid by the gas station', () => {
  test('a wallet with no ETH gets delegated: it signs the authorization, the gas station sends it', async () => {
    const { chain, wallet } = await setup({ sender: 0n })
    try {
      // The review names the account the authorization delegates: the gas station only sends it.
      const review = await prepareDelegation({ wallet, chain: 'ethereum', rpcUrl: chain.url, delegate: findDelegate('calibur'), gasStation: true })
      expect(review.description).toContain(`Delegation (EIP-7702): ${ANVIL[0]} runs the code of Calibur by Uniswap Labs, ${CALIBUR}`)
      expect(review.description).toContain('  For Ethereum (chain 1) only, authorization nonce 0')
      expect(review.description).toContain(`Sent and paid for by the gas station, Gas (${ANVIL[1]})`)
      const { exit, data } = await runCli(['delegation', 'set', 'calibur', '--gas-station', '--rpc', chain.url, '--yes'])
      expect(exit).toBe(0)
      expect(data).toMatchObject({ status: 'success', address: ANVIL[0], delegate: 'calibur', gasStation: ANVIL[1] })
      expect(chain.codeOf(ANVIL[0])).toBe(designator(CALIBUR))
      expect(chain.sent[0]).toMatchObject({ from: ANVIL[1], to: ANVIL[0], authorizations: [{ authority: ANVIL[0], address: CALIBUR, chainId: 1, nonce: 0 }] })
      expect(chain.balanceOf(ANVIL[0])).toBe(0n)
      expect(chain.balanceOf(ANVIL[1])).toBeLessThan(parseEther('1'))
      // The authorization used the account's nonce; the gas station's own went up.
      expect(chain.nonceOf(ANVIL[0])).toBe(1)
      expect(chain.nonceOf(ANVIL[1])).toBe(1)
    } finally {
      await chain.stop()
    }
  })
})

describe('sending, paid by the gas station', () => {
  test('Calibur: the wallet sends exactly the amount; the gas station pays the fee; recorded and logged', async () => {
    await setLogs(true)
    const { chain, wallet } = await setup()
    try {
      chain.setCode(ANVIL[0], designator(CALIBUR))
      const prepared = await prepareSend({ wallet, chain: 'ethereum', rpcUrl: chain.url, to: VITALIK, asset: { kind: 'native' }, amount: '0.1', gasStation: true })
      // The account running the calls itself (60,000), 60,000 for the signature and nonce, and 100,000 for storing a first batch nonce.
      expect(prepared.transaction).toMatchObject({ to: ANVIL[0], value: 0n, nonce: 0, gas: 220_000n })
      expect(prepared.sponsorship?.batch).toMatchObject({ account: ANVIL[0], delegate: CALIBUR, nonce: 0n, executor: ANVIL[1] })
      expect(prepared.description).toContain(`Runs a batch signed by ${ANVIL[0]}, through its delegation to Calibur (batch nonce 0):`)
      expect(prepared.description).toContain('  Send 0.1 ETH')
      expect(prepared.description).toContain(`  To: ${VITALIK}`)
      expect(prepared.description.find((l) => l.startsWith(`  Only ${ANVIL[1]} can send it, until `))).toBeDefined()
      expect(prepared.description).toContain(`Paid for by the gas station, Gas (${ANVIL[1]})`)

      const result = await executeSend(prepared)
      expect(result).toMatchObject({ status: 'success', signedWith: 'password' })
      expect(chain.sent[0]).toMatchObject({ from: ANVIL[1], to: ANVIL[0] })
      expect(chain.balanceOf(ANVIL[0])).toBe(parseEther('0.4'))
      expect(chain.balanceOf(VITALIK)).toBe(parseEther('0.1'))
      expect(chain.balanceOf(ANVIL[1])).toBeLessThan(parseEther('1'))
      expect(chain.batchNonceOf(ANVIL[0])).toBe(1n)
      // The next batch's nonce is stored already.
      const second = await prepareSend({ wallet, chain: 'ethereum', rpcUrl: chain.url, to: VITALIK, asset: { kind: 'native' }, amount: '0.1', gasStation: true })
      expect(second.transaction.gas).toBe(120_000n)
      expect((await runCli(['transactions'], z.object({ transactions: z.unknown() }))).data.transactions).toMatchObject([{ amount: '0.1 ETH', to: VITALIK }])
      expect((await loadLogs())[0]).toMatchObject({ action: 'send', text: `Sent 0.1 ETH from Anvil to ${VITALIK}, gas paid by the gas station, Gas (${ANVIL[1]})` })
    } finally {
      await chain.stop()
    }
  })

  test('max sends the whole balance, since the wallet pays no fee', async () => {
    const { chain } = await setup()
    try {
      chain.setCode(ANVIL[0], designator(CALIBUR))
      const { data } = await runCli(['send', 'max', VITALIK, '--gas-station', '--rpc', chain.url, '--yes'])
      expect(data).toMatchObject({ status: 'success', amount: '0.5', gasStation: ANVIL[1] })
      expect(chain.balanceOf(ANVIL[0])).toBe(0n)
    } finally {
      await chain.stop()
    }
  })

  test('Ambire: a token send, and a message', async () => {
    const { chain } = await setup({ sender: 0n })
    try {
      chain.setCode(ANVIL[0], designator(AMBIRE))
      const sent = await runCli(['send', '25', VITALIK, '--token', USDC, '--gas-station', '--rpc', chain.url, '--yes'])
      expect(sent.data).toMatchObject({ status: 'success', amount: '25', symbol: 'USDC', gasStation: ANVIL[1] })
      expect(chain.tokenBalanceOf(USDC, VITALIK)).toBe(25_000_000n)
      expect(chain.batchNonceOf(ANVIL[0])).toBe(1n)
      const message = await runCli(['message', VITALIK, 'gm', '--gas-station', '--rpc', chain.url, '--yes'])
      expect(message.data).toMatchObject({ status: 'success', message: 'gm', gasStation: ANVIL[1] })
      expect(chain.batchNonceOf(ANVIL[0])).toBe(2n)
    } finally {
      await chain.stop()
    }
  })

  test("refuses what it can't do, before signing anything", async () => {
    const { chain } = await setup()
    const send = (...extra: string[]) => runCli(['send', '0.1', VITALIK, '--gas-station', '--rpc', chain.url, '--yes', ...extra])
    try {
      expect((await send()).data).toMatchObject({ code: 'DELEGATION_REQUIRED', message: "Anvil isn't delegated on Ethereum, so the gas station can't send for it" })
      chain.setCode(ANVIL[0], designator(SIMPLE))
      expect((await send()).data).toMatchObject({ code: 'DELEGATION_REQUIRED', message: stringContaining("Simple7702Account by the Ethereum Foundation's account-abstraction team") })
      chain.setCode(ANVIL[0], designator(CALIBUR))
      expect((await send('--wallet', 'Gas')).data).toMatchObject({ code: 'INVALID_INPUT', message: 'Gas is the gas station' })
      expect((await runCli(['send', '1', VITALIK, '--gas-station', '--rpc', chain.url, '--yes'])).data).toMatchObject({ code: 'INSUFFICIENT_FUNDS' })
      await runCli(['settings', 'gas-station', '--off'])
      expect((await send()).data).toMatchObject({ code: 'NO_GAS_STATION' })
      await runCli(['settings', 'gas-station', 'Gas'])
      await setOfflineMode(true)
      expect((await send()).data).toMatchObject({ code: 'OFFLINE' })
      await setOfflineMode(false)
      expect(chain.sent).toHaveLength(0)
    } finally {
      await chain.stop()
    }
    const poor = mockChain({ balances: { [ANVIL[0]]: parseEther('1'), [ANVIL[1]]: 1n } })
    try {
      poor.setCode(ANVIL[0], designator(CALIBUR))
      expect((await runCli(['send', '0.1', VITALIK, '--gas-station', '--rpc', poor.url, '--yes'])).data).toMatchObject({
        code: 'INSUFFICIENT_FUNDS',
        message: stringContaining('The gas station, Gas, needs up to'),
      })
    } finally {
      await poor.stop()
    }
  })

  test('a Calibur batch runs only when the gas station sends it', async () => {
    const { chain, wallet } = await setup()
    try {
      chain.setCode(ANVIL[0], designator(CALIBUR))
      const prepared = await prepareSend({ wallet, chain: 'ethereum', rpcUrl: chain.url, to: VITALIK, asset: { kind: 'native' }, amount: '0.1', gasStation: true })
      const batch = prepared.sponsorship!.batch
      const { mnemonicToAccount } = await import('viem/accounts')
      const typedData = (await import('../src/lib/batch')).batchTypedData(batch)
      if (typedData.primaryType !== 'SignedBatchedCall') throw new Error('not a Calibur batch')
      const signature = await mnemonicToAccount(ANVIL_PHRASE).signTypedData(typedData)
      const data = executeData(batch, signature)
      expect(decodeExecute(data)).toMatchObject({ kind: 'calibur', executor: ANVIL[1], nonce: 0n, addedKey: false })
      const client = createPublicClient({ transport: http(chain.url) })
      await expect(client.call({ account: STRANGER, to: ANVIL[0], data })).rejects.toThrow('Unauthorized')
      expect((await client.call({ account: ANVIL[1], to: ANVIL[0], data })).data).toBeUndefined()
    } finally {
      await chain.stop()
    }
  })
})

describe.skipIf(process.platform === 'win32')('the ethnym agent', () => {
  test('signs the batch and the gas station’s transaction, describing the calls both times', async () => {
    const { chain, wallet } = await setup()
    const { accountPrivateKey } = await import('../src/lib/account-key')
    const asked: { title: string; lines: string[] }[] = []
    await serveAgent({
      confirm: async (title, lines) => {
        asked.push({ title, lines })
        return 'sign'
      },
    })
    const gas = (await resolveWallet('Gas')).wallet
    unwrap(await agentRequest({ type: 'add', address: ANVIL[0], label: 'Anvil', privateKey: await accountPrivateKey(wallet, 'pw'), lifetimeSeconds: null, confirm: true }))
    unwrap(await agentRequest({ type: 'add', address: ANVIL[1], label: 'Gas', privateKey: await accountPrivateKey(gas, 'pw'), lifetimeSeconds: null, confirm: true }))
    delete process.env.ETHNYM_PASSWORD
    try {
      chain.setCode(ANVIL[0], designator(CALIBUR))
      const result = await executeSend(await prepareSend({ wallet, chain: 'ethereum', rpcUrl: chain.url, to: VITALIK, asset: { kind: 'native' }, amount: '0.1', gasStation: true }))
      expect(result).toMatchObject({ status: 'success', signedWith: 'agent' })
      expect(asked.map((a) => a.title)).toEqual(['ethnym: sign this batch?', 'ethnym: sign this transaction?'])
      for (const { lines } of asked) {
        expect(lines).toContain(`Runs a batch signed by ${ANVIL[0]}, through its delegation to Calibur (batch nonce 0):`)
        expect(lines).toContain('  Send 0.1 ETH')
      }
      expect(formatEther(chain.balanceOf(VITALIK))).toBe('0.1')

      // A switch to Ambire, paid by the gas station: the account approves its authorization, then the gas station its transaction.
      asked.length = 0
      const switched = await executeDelegation(await prepareDelegation({ wallet, chain: 'ethereum', rpcUrl: chain.url, delegate: findDelegate('ambire'), gasStation: true }))
      expect(switched).toMatchObject({ status: 'success', signedWith: 'agent' })
      expect(chain.codeOf(ANVIL[0])).toBe(designator(AMBIRE))
      expect(asked.map((a) => a.title)).toEqual(["ethnym: change this account's delegation?", 'ethnym: sign this transaction?'])
      expect(asked[0]!.lines).toContain(`Delegation (EIP-7702): ${ANVIL[0]} runs the code of AmbireAccount7702 by Ambire, ${AMBIRE}`)
      expect(asked[0]!.lines).toContain('Another wallet sends it, and pays the fee.')
      expect(asked[1]!.lines).toContain(`From: Gas`)
      // Recovered from the signed authorization: the account it delegates, not the gas station signing.
      expect(asked[1]!.lines).toContain(`Delegation (EIP-7702): ${ANVIL[0]} runs the code of AmbireAccount7702 by Ambire, ${AMBIRE}`)

      // Refused: another contract, a batch for another account, and a Calibur batch anyone could send.
      const batch: Batch = { account: ANVIL[0], delegate: CALIBUR, chainId: 1, calls: [{ to: VITALIK, value: 1n, data: '0x' }], nonce: 1n, executor: ANVIL[1], deadline: 9_999_999_999n }
      expect(await ask({ ...batch, delegate: SIMPLE })).toMatchObject({ ok: false, code: 'UNSAFE_TRANSACTION', message: stringContaining("isn't Calibur or AmbireAccount7702") })
      expect(await ask({ ...batch, account: ANVIL[1] })).toMatchObject({ ok: false, code: 'UNSAFE_TRANSACTION', message: stringContaining('not the signing account') })
      expect(await ask({ ...batch, executor: null })).toMatchObject({ ok: false, code: 'UNSAFE_TRANSACTION', message: stringContaining('must name the one wallet') })
      // A bare authorization: only ethnym's contracts, only one chain.
      expect(await agentRequest({ type: 'sign-authorization', address: ANVIL[0], contract: VITALIK, chainId: 1, nonce: 0 })).toMatchObject({ ok: false, code: 'UNSAFE_TRANSACTION' })
      expect(await agentRequest({ type: 'sign-authorization', address: ANVIL[0], contract: CALIBUR, chainId: 0, nonce: 0 })).toMatchObject({ ok: false, code: 'UNSAFE_TRANSACTION' })
      const signed = unwrap(await agentRequest({ type: 'sign-authorization', address: ANVIL[0], contract: CALIBUR, chainId: 1, nonce: 3 })).signed
      expect(signed).toMatch(/^0x[0-9a-f]{130}$/)
      expect(privateKeyToAccount(ANVIL_KEY_1).address).toBe(ANVIL[1])
    } finally {
      await agentRequest({ type: 'remove-all' })
      await chain.stop()
    }
  })
})
