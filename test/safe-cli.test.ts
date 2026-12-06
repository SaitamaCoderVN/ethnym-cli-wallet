import { afterEach, describe, expect, test } from 'bun:test'
import { z } from 'incur'
import { getAddress, parseEther } from 'viem'
import { agentRequest, unwrap } from '../src/lib/agent/client'
import { serveAgent } from '../src/lib/agent/server'
import { loadTransactions } from '../src/lib/transactions'
import { findSafe } from '../src/lib/safe/safes'
import { executeSafeSend, prepareSafeSend } from '../src/lib/safe/safe-send'
import { plainSafeTx, safeTxToJson } from '../src/lib/safe/safe-tx'
import { newSafeSetup, predictSafeAddress } from '../src/lib/safe/setup'
import { SAFE_1_5_0 } from '../src/lib/safe/deployments'
import { addRpc, selectRpc } from '../src/lib/settings-store'
import { importSecretWallet, loadWallets } from '../src/lib/wallets'
import { ANVIL, ANVIL_KEY_1, ANVIL_PHRASE, runCli, SLOW_TEST_MS, useTempHome, VITALIK } from './helpers'
import { mockChain } from './mock-chain'

useTempHome()

const USDC = '0xA0b86991c6218b36c1d19D4a2e9Eb0cE3606eB48'
const OWNERS = [ANVIL[0], ANVIL[1], ANVIL[2]]
/** The 2-of-3 Safe these tests create first: salt nonce 0. */
const SAFE = predictSafeAddress(newSafeSetup({ owners: [...OWNERS], threshold: 2 }))

const chains: ReturnType<typeof mockChain>[] = []
afterEach(async () => {
  for (const c of chains.splice(0)) await c.stop()
})

/** Two signers of SAFE on this device, Ethereum and Base mocks with Safe's contracts, and the Safe funded on Ethereum. */
async function setup() {
  await importSecretWallet({ secret: ANVIL_PHRASE, name: 'Anvil', password: 'pw' })
  await importSecretWallet({ secret: ANVIL_KEY_1, name: 'Second', password: 'pw' })
  process.env.ETHNYM_PASSWORD = 'pw'
  const eth = mockChain({
    chainId: 1,
    safeContracts: true,
    balances: { [ANVIL[0]]: parseEther('1'), [SAFE]: parseEther('2') },
    tokens: { [USDC]: { name: 'USD Coin', symbol: 'USDC', decimals: 6, balances: { [SAFE]: 50_000_000n } } },
  })
  const base = mockChain({ chainId: 8453, safeContracts: true, balances: { [ANVIL[1]]: parseEther('1') } })
  chains.push(eth, base)
  await selectRpc((await addRpc({ url: eth.url, chain: 'ethereum' })).id)
  await selectRpc((await addRpc({ url: base.url, chain: 'base' })).id)
  return { eth, base }
}

const owners = ['--owner', 'Anvil,Second', '--owner', ANVIL[2]]

/** What safe list prints. */
const Safes = z.object({ safes: z.unknown() })
/** What safe info prints: each network's state, with its warnings. */
const Info = z.looseObject({ networks: z.array(z.looseObject({ warnings: z.array(z.string()) })) })
/** What a failed command prints: its code, and the message. */
const Failure = z.looseObject({ message: z.string() })

describe('ethnym safe', () => {
  test('predicts, then creates at the same address on every network, without deploying', async () => {
    await setup()
    const predicted = await runCli(['safe', 'predict', ...owners, '--threshold', '2', '--chain', 'ethereum,base'])
    expect(predicted).toMatchObject({
      exit: 0,
      data: {
        address: SAFE,
        version: '1.5.0',
        threshold: 2,
        saltNonce: '0',
        owners: [
          { address: ANVIL[0], label: 'Anvil' },
          { address: ANVIL[1], label: 'Second' },
          { address: ANVIL[2], label: null },
        ],
        networks: [
          { chain: 'ethereum', address: SAFE, status: 'available' },
          { chain: 'base', address: SAFE, status: 'available' },
        ],
        warnings: [],
      },
    })

    // Agents must say yes; there's no one to ask.
    expect((await runCli(['safe', 'create', '--name', 'Team', ...owners, '--threshold', '2', '--chain', 'ethereum,base'])).data).toMatchObject({ code: 'TTY_REQUIRED' })
    const created = await runCli(['safe', 'create', '--name', 'Team', ...owners, '--threshold', '2', '--chain', 'ethereum', '--chain', 'base', '--yes'])
    expect(created).toMatchObject({
      exit: 0,
      data: {
        name: 'Team',
        address: SAFE,
        deployments: [
          { chain: 'ethereum', status: 'counterfactual', txHash: null },
          { chain: 'base', status: 'counterfactual', txHash: null },
        ],
      },
    })
    expect((await runCli(['safe', 'list'], Safes)).data.safes).toMatchObject([{ name: 'Team', address: SAFE, threshold: 2, imported: false }])

    // The same signers again: the next salt nonce, since this address is taken.
    const next = await runCli(['safe', 'predict', ...owners, '--threshold', '2', '--chain', 'ethereum'], z.object({ saltNonce: z.unknown(), address: z.unknown() }))
    expect(next.data.saltNonce).toBe('1')
    expect(next.data.address).not.toBe(SAFE)
    // A fixed salt nonce is kept, and saving it twice is refused.
    expect((await runCli(['safe', 'create', '--name', 'Again', ...owners, '--threshold', '2', '--salt-nonce', '0', '--yes'])).data).toMatchObject({ code: 'DUPLICATE' })
  })

  test('sends from the Safe: the first send deploys it, the next only executes', async () => {
    const { eth } = await setup()
    await runCli(['safe', 'create', '--name', 'Team', ...owners, '--threshold', '2', '--chain', 'ethereum,base', '--yes'])

    expect((await runCli(['safe', 'send', 'Team', '0.1', VITALIK, '--chain', 'ethereum'])).data).toMatchObject({ code: 'TTY_REQUIRED' })
    const first = await runCli(['safe', 'send', 'Team', '0.1', VITALIK, '--chain', 'ethereum', '--yes'], z.looseObject({ signers: z.array(z.string()), hash: z.unknown() }))
    expect(first).toMatchObject({ exit: 0, data: { status: 'success', deployed: true, safe: SAFE, to: VITALIK, amount: '0.1', symbol: 'ETH', executor: ANVIL[0] } })
    expect(first.data.signers.toSorted()).toEqual([ANVIL[0], ANVIL[1]].toSorted())
    // One transaction, to MultiSendCallOnly: the factory, then execTransaction.
    expect(eth.sent).toHaveLength(1)
    expect(eth.sent[0]!.to).toBe(SAFE_1_5_0.multiSendCallOnly.address)
    expect(eth.safe(SAFE)).toMatchObject({ threshold: 2, nonce: 1n })
    expect(eth.balanceOf(VITALIK)).toBe(parseEther('0.1'))
    expect(eth.balanceOf(SAFE)).toBe(parseEther('1.9'))
    expect((await findSafe('Team')).networks).toMatchObject({ ethereum: { status: 'deployed', txHash: first.data.hash }, base: { status: 'counterfactual' } })

    const second = await runCli(['safe', 'send', 'Team', '5', VITALIK, '--chain', 'ethereum', '--token', USDC, '--yes'])
    expect(second).toMatchObject({ exit: 0, data: { status: 'success', deployed: false, amount: '5', symbol: 'USDC' } })
    expect(eth.sent[1]!.to).toBe(SAFE)
    expect(eth.safe(SAFE)!.nonce).toBe(2n)
    expect(eth.tokenBalanceOf(USDC, VITALIK)).toBe(5_000_000n)

    // Activity is the Safe's.
    expect((await loadTransactions()).map((a) => [a.from, a.type])).toEqual([
      [SAFE, 'native'],
      [SAFE, 'erc20'],
    ])

    expect((await runCli(['safe', 'send', 'Team', '10', VITALIK, '--chain', 'ethereum', '--yes'])).data).toMatchObject({ code: 'INSUFFICIENT_FUNDS' })
  }, SLOW_TEST_MS)

  test('a Safe send carries a message, but not to a contract', async () => {
    const { eth } = await setup()
    await runCli(['safe', 'create', '--name', 'Team', ...owners, '--threshold', '2', '--chain', 'ethereum', '--yes'])
    const sent = await runCli(['safe', 'send', 'Team', '0.1', VITALIK, '--chain', 'ethereum', '--message', 'Rent, May', '--yes'])
    expect(sent).toMatchObject({ exit: 0, data: { status: 'success', message: 'Rent, May' } })
    expect(eth.balanceOf(VITALIK)).toBe(parseEther('0.1'))
    expect((await loadTransactions())[0]).toMatchObject({ from: SAFE, type: 'native', message: 'Rent, May' })
    eth.setCode(VITALIK, '0x6080604052')
    expect((await runCli(['safe', 'send', 'Team', '0.1', VITALIK, '--chain', 'ethereum', '--message', 'hi', '--yes'])).data).toMatchObject({
      code: 'INVALID_INPUT',
      message: `${VITALIK} is a contract, which would read the message as a call`,
    })
  })

  test('deploys on any network, reads it back, and forgets it', async () => {
    const { base } = await setup()
    await runCli(['safe', 'create', '--name', 'Team', ...owners, '--threshold', '2', '--chain', 'ethereum', '--yes'])
    expect((await runCli(['safe', 'deploy', 'Team', '--chain', 'base', '--wallet', 'Second'])).data).toMatchObject({ code: 'TTY_REQUIRED' })
    // Base wasn't one of its networks: the address is the same anyway.
    const deployed = await runCli(['safe', 'deploy', 'Team', '--chain', 'base', '--wallet', 'Second', '--yes'])
    expect(deployed).toMatchObject({ exit: 0, data: { chain: 'base', address: SAFE, status: 'deployed', alreadyDeployed: false } })
    expect(base.safe(SAFE)).toMatchObject({ threshold: 2, nonce: 0n, owners: OWNERS.map((o) => o.toLowerCase()) })
    expect((await runCli(['safe', 'deploy', 'Team', '--chain', 'base', '--wallet', 'Second', '--yes'])).data).toMatchObject({ alreadyDeployed: true, txHash: null })

    const info = await runCli(['safe', 'info', 'Team', '--chain', 'ethereum,base'], Info)
    expect(info).toMatchObject({
      exit: 0,
      data: {
        name: 'Team',
        address: SAFE,
        networks: [
          { chain: 'ethereum', deployed: false, threshold: 2, owners: OWNERS, nonce: '0', balance: '2', symbol: 'ETH' },
          { chain: 'base', deployed: true, version: '1.5.0', threshold: 2, owners: OWNERS, nonce: '0', modules: [], guard: null, fallbackHandler: SAFE_1_5_0.fallbackHandler.address, warnings: [] },
        ],
      },
    })
    expect(info.data.networks[0]!.warnings[0]).toContain('Not deployed yet')

    expect((await runCli(['safe', 'remove', 'Team'])).data).toMatchObject({ code: 'TTY_REQUIRED' })
    expect((await runCli(['safe', 'remove', SAFE, '--yes'])).data).toMatchObject({ name: 'Team' })
    expect((await runCli(['safe', 'list'], Safes)).data.safes).toEqual([])
  })

  test('proposes, rather than failing, when this device has some of the signers', async () => {
    await setup()
    // The Safe itself has nothing on Ethereum, so it stops at the balance; the point is it gets that far.
    await runCli(['safe', 'create', '--name', 'Strict', ...owners, '--threshold', '3', '--chain', 'ethereum', '--yes'])
    const { data } = await runCli(['safe', 'send', 'Strict', '0.1', VITALIK, '--chain', 'ethereum', '--yes'], Failure)
    expect(data).toMatchObject({ code: 'INSUFFICIENT_FUNDS' })
    expect(data.message).toContain('The Safe has 0')
  })

  test('imports an existing Safe by address, with warnings about modules and guards', async () => {
    await importSecretWallet({ secret: ANVIL_PHRASE, name: 'Anvil', password: 'pw' })
    const OLD = getAddress('0x00000000000000000000000000000000000ba5e5')
    const MODULE = '0x000000000000000000000000000000000000d0d0'
    const eth = mockChain({ chainId: 1, safeContracts: true, safes: { [OLD]: { owners: [ANVIL[0], VITALIK], threshold: 1, nonce: 7n, modules: [MODULE] } } })
    const base = mockChain({ chainId: 8453, safeContracts: true })
    chains.push(eth, base)
    await selectRpc((await addRpc({ url: eth.url, chain: 'ethereum' })).id)
    await selectRpc((await addRpc({ url: base.url, chain: 'base' })).id)

    expect((await runCli(['safe', 'import', VITALIK, '--name', 'Nope', '--chain', 'ethereum,base'])).data).toMatchObject({ code: 'NOT_FOUND' })
    const imported = await runCli(['safe', 'import', OLD, '--name', 'Old', '--chain', 'ethereum,base'])
    expect(imported).toMatchObject({ exit: 0, data: { name: 'Old', address: getAddress(OLD), imported: true, threshold: null, networks: [{ chain: 'ethereum', status: 'deployed' }] } })
    const info = await runCli(['safe', 'info', 'Old'], Info)
    expect(info.data.networks).toMatchObject([{ chain: 'ethereum', nonce: '7', threshold: 1, modules: [getAddress(MODULE)] }])
    expect(info.data.networks[0]!.warnings[0]).toContain('a module can move funds without the signers')
    // Its setup isn't known, so it can't be deployed elsewhere.
    expect((await runCli(['safe', 'deploy', 'Old', '--chain', 'base', '--yes'])).data).toMatchObject({ code: 'SAFE_UNSUPPORTED' })
  })

  test("refuses networks where Safe's contracts aren't the expected ones", async () => {
    const { eth } = await setup()
    eth.setCode(SAFE_1_5_0.safeToL2Setup.address, '0x00')
    const { data } = await runCli(['safe', 'predict', ...owners, '--threshold', '2', '--chain', 'ethereum'], Failure)
    expect(data).toMatchObject({ code: 'SAFE_UNSUPPORTED' })
    expect(data.message).toContain('safeToL2Setup')
  })
})

describe.skipIf(process.platform === 'win32')('Safe signatures through the ethnym agent', () => {
  test('signs Safe transactions it can describe, and refuses delegatecalls', async () => {
    const { eth } = await setup()
    await runCli(['safe', 'create', '--name', 'Team', ...owners, '--threshold', '2', '--chain', 'ethereum', '--yes'])
    const { accountPrivateKey } = await import('../src/lib/account-key')
    await serveAgent()
    const wallets = await loadWallets()
    try {
      for (const w of wallets) {
        unwrap(await agentRequest({ type: 'add', address: w.address as `0x${string}`, label: w.name, privateKey: await accountPrivateKey(w, 'pw'), lifetimeSeconds: null, confirm: false }))
      }
      delete process.env.ETHNYM_PASSWORD
      const safe = await findSafe('Team')
      const result = await executeSafeSend(await prepareSafeSend({ safe, chain: 'ethereum', to: VITALIK, asset: { kind: 'native' }, amount: '0.1' }))
      expect(result).toMatchObject({ signedWith: 'agent', status: 'success', deployed: true })
      expect(eth.safe(SAFE)!.nonce).toBe(1n)

      const delegatecall = { ...safeTxToJson(plainSafeTx({ to: VITALIK, value: 0n }, 1n)), operation: 1 }
      const refused = await agentRequest({ type: 'sign-safe-tx', address: ANVIL[0], chainId: 1, safe: SAFE, tx: delegatecall })
      expect(refused).toMatchObject({ ok: false, code: 'UNSAFE_TRANSACTION' })
    } finally {
      await agentRequest({ type: 'remove-all' })
    }
  })
})
