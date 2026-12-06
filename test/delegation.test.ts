import { describe, expect, test } from 'bun:test'
import { z } from 'incur'
import { parseEther, serializeTransaction, type TransactionSerializableEIP1559, zeroAddress } from 'viem'
import { agentRequest, unwrap } from '../src/lib/agent/client'
import { describeTransaction } from '../src/lib/agent/describe'
import { serveAgent } from '../src/lib/agent/server'
import { DELEGATES, delegationProblems, PLACEHOLDER_SIGNATURE, unsignedDelegation } from '../src/lib/delegates'
import { executeDelegation, findDelegate, parseDelegation, prepareDelegation } from '../src/lib/delegation'
import { loadLogs } from '../src/lib/logs'
import { withProgress } from '../src/lib/progress'
import { setLogs } from '../src/lib/settings-store'
import { importSecretWallet, resolveWallet } from '../src/lib/wallets'
import { ANVIL, ANVIL_PHRASE, runCli, useTempHome, VITALIK } from './helpers'
import { mockChain } from './mock-chain'
import { stringContaining } from './matchers'

useTempHome()

const [SIMPLE, CALIBUR, AMBIRE] = DELEGATES.map((d) => d.address) as [`0x${string}`, `0x${string}`, `0x${string}`]
const designator = (contract: string): `0x${string}` => `0xef0100${contract.slice(2).toLowerCase()}`

async function setup() {
  await importSecretWallet({ secret: ANVIL_PHRASE, name: 'Anvil', password: 'pw' })
  process.env.ETHNYM_PASSWORD = 'pw'
  const chain = mockChain({ balances: { [ANVIL[0]]: parseEther('1') } })
  const { wallet } = await resolveWallet()
  return { chain, wallet }
}

/** Asks the running agent to sign a delegation transaction to `contract`. */
const ask = (transaction: TransactionSerializableEIP1559, contract: `0x${string}`) =>
  agentRequest({ type: 'sign-delegation', address: ANVIL[0], transaction: serializeTransaction(transaction), contract })

/** A delegation transaction from ANVIL[0] to itself, for the signing rules. */
const TX: TransactionSerializableEIP1559 & { chainId: number; nonce: number } = {
  type: 'eip1559',
  chainId: 1,
  nonce: 4,
  to: ANVIL[0],
  value: 0n,
  gas: 60_000n,
  maxFeePerGas: 10n ** 10n,
  maxPriorityFeePerGas: 10n ** 9n,
}

describe('the contracts and the rules', () => {
  test('three contracts, each with a description; found by id, name or address', () => {
    expect(DELEGATES.map((d) => d.id)).toEqual(['simple7702', 'calibur', 'ambire'])
    for (const d of DELEGATES) {
      expect(d.summary.length).toBeGreaterThan(20)
      expect(d.details.length).toBeGreaterThanOrEqual(3)
    }
    expect(findDelegate('Calibur').id).toBe('calibur')
    expect(findDelegate('simple7702account').id).toBe('simple7702')
    expect(findDelegate('ambire').id).toBe('ambire')
    expect(findDelegate(AMBIRE.toLowerCase()).id).toBe('ambire')
    expect(() => findDelegate('metamask')).toThrow('ethnym doesn\'t delegate to "metamask"')
  })

  test("reads an address's code as a delegation", () => {
    expect(parseDelegation('0x')).toEqual({ kind: 'none' })
    expect(parseDelegation(designator(CALIBUR))).toMatchObject({ kind: 'delegated', contract: CALIBUR, delegate: { id: 'calibur' } })
    expect(parseDelegation(designator(VITALIK))).toMatchObject({ kind: 'delegated', contract: VITALIK, delegate: null })
    expect(parseDelegation('0x6080604052')).toEqual({ kind: 'contract' })
  })

  test('signs only a transaction to itself that does nothing else, to one of the three or to remove it', () => {
    expect(delegationProblems(ANVIL[0] as `0x${string}`, TX, CALIBUR)).toEqual([])
    expect(delegationProblems(ANVIL[0] as `0x${string}`, TX, zeroAddress)).toEqual([])
    expect(delegationProblems(ANVIL[0] as `0x${string}`, TX, VITALIK)).toEqual([stringContaining("isn't one of ethnym's delegation contracts")])
    expect(delegationProblems(ANVIL[0] as `0x${string}`, { ...TX, to: VITALIK }, CALIBUR)).toEqual(['it must be a transaction from the account to itself'])
    expect(delegationProblems(ANVIL[0] as `0x${string}`, { ...TX, value: 1n }, CALIBUR)).toEqual(['it must not send anything'])
    expect(delegationProblems(ANVIL[0] as `0x${string}`, { ...TX, data: '0x12345678' }, CALIBUR)).toEqual(['it must not call anything'])
    expect(delegationProblems(ANVIL[0] as `0x${string}`, { ...TX, chainId: 0 }, CALIBUR)).toEqual(['it must name one chain'])
  })

  test('describes authorizations, with warnings for every chain and unknown contracts', () => {
    const lines = describeTransaction(unsignedDelegation(TX, CALIBUR))
    expect(lines).toEqual([
      'Network: Ethereum (chain 1)',
      `To: ${ANVIL[0]} (no ETH, no call)`,
      `Delegation (EIP-7702): the account that signs the authorization runs the code of Calibur by Uniswap Labs, ${CALIBUR}`,
      '  For Ethereum (chain 1) only, authorization nonce 5',
      'Max network fee: 0.0006 ETH',
    ])
    const risky = describeTransaction({ ...TX, type: 'eip7702', authorizationList: [{ address: VITALIK, chainId: 0, nonce: 0, ...PLACEHOLDER_SIGNATURE }] })
    expect(risky).toContain('  WARNING: good on every chain, not just this one')
    expect(risky).toContain("  WARNING: not one of ethnym's delegation contracts: its code would control the account")
    expect(describeTransaction(unsignedDelegation(TX, zeroAddress))).toContain('Delegation (EIP-7702): removed, the account that signs the authorization goes back to a plain account')
  })
})

describe('changing a delegation', () => {
  test('delegates, switches and removes, each a type-4 transaction to itself', async () => {
    const { chain, wallet } = await setup()
    try {
      const prepared = await prepareDelegation({ wallet, chain: 'ethereum', rpcUrl: chain.url, delegate: findDelegate('calibur') })
      // The estimate (46,000), 10,000 for the contract's code, and 50,000 for storing a first delegation, which some chains' estimates miss.
      expect(prepared.transaction).toMatchObject({ to: ANVIL[0], value: 0n, nonce: 0, gas: 106_000n })
      expect(prepared.description).toContain('  For Ethereum (chain 1) only, authorization nonce 1')
      expect(prepared.description).toContain('Calibur by Uniswap Labs: Several calls in one transaction, which another wallet you name can send and pay for.')
      const result = await executeDelegation(prepared)
      expect(result).toMatchObject({ status: 'success', signedWith: 'password' })
      expect(chain.codeOf(ANVIL[0])).toBe(designator(CALIBUR))
      expect(chain.nonceOf(ANVIL[0])).toBe(2)
      expect(chain.sent[0]!.authorizations).toEqual([{ authority: ANVIL[0], address: CALIBUR, chainId: 1, nonce: 1 }])

      const next = await prepareDelegation({ wallet, chain: 'ethereum', rpcUrl: chain.url, delegate: findDelegate('ambire') })
      expect(next.description).toContain(`Replaces: Calibur by Uniswap Labs, ${CALIBUR}`)
      // A switch overwrites the delegation it stored: no more for that.
      expect(next.transaction.gas).toBe(56_000n)
      await executeDelegation(next)
      expect(chain.codeOf(ANVIL[0])).toBe(designator(AMBIRE))

      await executeDelegation(await prepareDelegation({ wallet, chain: 'ethereum', rpcUrl: chain.url, delegate: null }))
      expect(chain.codeOf(ANVIL[0])).toBe('0x')
    } finally {
      await chain.stop()
    }
  })

  test('says what it is doing', async () => {
    const { chain, wallet } = await setup()
    const messages: string[] = []
    try {
      await withProgress(
        (m) => messages.push(m),
        async () => executeDelegation(await prepareDelegation({ wallet, chain: 'ethereum', rpcUrl: chain.url, delegate: findDelegate('simple7702') })),
      )
      const steps = messages.map((m) => m.replace(/\(\d+s\)/, '(Ns)').replace(/0x[0-9a-f]{8}…/, '0x…').replace(/block \d+/, 'block N').replace(/localhost:\d+/, 'localhost'))
      expect([...new Set(steps)]).toEqual([
        'Connecting to localhost (Ethereum)…',
        "Reading Anvil's delegation, nonce and balance on Ethereum…",
        'Estimating gas…',
        "Decrypting Anvil's keystore…",
        'Reading the nonce…',
        'Signing…',
        'Broadcasting to localhost…',
        'Sent 0x…, waiting for it to be mined (Ns)…',
        'Mined in block N',
      ])
      expect(chain.codeOf(ANVIL[0])).toBe(designator(SIMPLE))
    } finally {
      await chain.stop()
    }
  })

  test('refuses what would do nothing, or what the wallet can’t pay for', async () => {
    const { chain, wallet } = await setup()
    try {
      const prepare = (delegate: ReturnType<typeof findDelegate> | null) => prepareDelegation({ wallet, chain: 'ethereum', rpcUrl: chain.url, delegate })
      await expect(prepare(null)).rejects.toMatchObject({ code: 'INVALID_INPUT', message: 'Anvil has no delegation on Ethereum to remove' })
      await executeDelegation(await prepare(findDelegate('calibur')))
      await expect(prepare(findDelegate('calibur'))).rejects.toMatchObject({ code: 'DUPLICATE', message: 'Anvil already delegates to Calibur on Ethereum' })
      chain.setCode(ANVIL[0], '0x6080604052')
      await expect(prepare(findDelegate('ambire'))).rejects.toMatchObject({ message: stringContaining('is a contract on Ethereum') })
    } finally {
      await chain.stop()
    }
    const poor = mockChain({ balances: { [ANVIL[0]]: 1n } })
    try {
      await expect(prepareDelegation({ wallet, chain: 'ethereum', rpcUrl: poor.url, delegate: findDelegate('calibur') })).rejects.toMatchObject({
        code: 'INSUFFICIENT_FUNDS',
        message: stringContaining('Anvil needs up to 0.002226 ETH on Ethereum for the network fee, and has 0.000000000000000001'),
      })
    } finally {
      await poor.stop()
    }
  })

  test('logs each change, with the contract it replaced', async () => {
    await setLogs(true)
    const { chain, wallet } = await setup()
    try {
      await executeDelegation(await prepareDelegation({ wallet, chain: 'ethereum', rpcUrl: chain.url, delegate: findDelegate('calibur') }))
      await executeDelegation(await prepareDelegation({ wallet, chain: 'ethereum', rpcUrl: chain.url, delegate: null }))
      const logs = await loadLogs()
      expect(logs.slice(0, 2)).toMatchObject([
        { action: 'delegation.remove', text: `Removed Anvil's delegation (it delegated to Calibur by Uniswap Labs, ${CALIBUR}) on Ethereum`, chain: 'ethereum' },
        { action: 'delegation.set', text: `Delegated Anvil to Calibur by Uniswap Labs, ${CALIBUR} on Ethereum`, chain: 'ethereum' },
      ])
    } finally {
      await chain.stop()
    }
  })
})

describe.skipIf(process.platform === 'win32')('the ethnym agent', () => {
  test('signs a delegation to one of the three, describing it; refuses anything else', async () => {
    const { chain, wallet } = await setup()
    const asked: string[][] = []
    const { accountPrivateKey } = await import('../src/lib/account-key')
    await serveAgent({
      confirm: async (_title, lines) => {
        asked.push(lines)
        return 'sign'
      },
    })
    unwrap(await agentRequest({ type: 'add', address: ANVIL[0], label: 'Anvil', privateKey: await accountPrivateKey(wallet, 'pw'), lifetimeSeconds: null, confirm: true }))
    delete process.env.ETHNYM_PASSWORD
    try {
      const result = await executeDelegation(await prepareDelegation({ wallet, chain: 'ethereum', rpcUrl: chain.url, delegate: findDelegate('ambire') }))
      expect(result).toMatchObject({ signedWith: 'agent', status: 'success' })
      expect(chain.codeOf(ANVIL[0])).toBe(designator(AMBIRE))
      expect(asked[0]).toContain(`Delegation (EIP-7702): the account that signs the authorization runs the code of AmbireAccount7702 by Ambire, ${AMBIRE}`)

      expect(await ask(TX, VITALIK)).toMatchObject({ ok: false, code: 'UNSAFE_TRANSACTION', message: stringContaining("isn't one of ethnym's delegation contracts") })
      expect(await ask({ ...TX, to: VITALIK }, CALIBUR)).toMatchObject({ ok: false, code: 'UNSAFE_TRANSACTION' })
      expect(await ask({ ...TX, value: 1n }, CALIBUR)).toMatchObject({ ok: false, code: 'UNSAFE_TRANSACTION' })
      expect(asked).toHaveLength(1)
    } finally {
      await agentRequest({ type: 'remove-all' })
      await chain.stop()
    }
  })
})

describe('ethnym delegation, as an agent', () => {
  test('contracts works offline and lists all three', async () => {
    const { data } = await runCli(['delegation', 'contracts'], z.object({ contracts: z.array(z.object({ id: z.string(), address: z.string() })) }))
    expect(data.contracts.map((c) => [c.id, c.address])).toEqual([
      ['simple7702', SIMPLE],
      ['calibur', CALIBUR],
      ['ambire', AMBIRE],
    ])
  })

  test('show, then set (with --yes without a terminal), switch and remove', async () => {
    const { chain } = await setup()
    try {
      expect((await runCli(['delegation', 'show', '--rpc', chain.url])).data).toMatchObject({ address: ANVIL[0], state: 'none', contract: null, text: 'No delegation: a plain account' })
      expect((await runCli(['delegation', 'set', 'calibur', '--rpc', chain.url])).data).toMatchObject({ code: 'TTY_REQUIRED' })
      expect((await runCli(['delegation', 'set', 'metamask', '--rpc', chain.url, '--yes'])).data).toMatchObject({ code: 'INVALID_INPUT', hint: stringContaining('simple7702, calibur, ambire') })

      const set = await runCli(['delegation', 'set', 'calibur', '--rpc', chain.url, '--yes'])
      expect(set.exit).toBe(0)
      expect(set.data).toMatchObject({ status: 'success', address: ANVIL[0], chain: 'ethereum', contract: CALIBUR, delegate: 'calibur', previous: null })
      expect((await runCli(['delegation', 'show', '--rpc', chain.url])).data).toMatchObject({ state: 'delegated', contract: CALIBUR, delegate: 'calibur', name: 'Calibur' })

      expect((await runCli(['delegation', 'set', 'ambire', '--rpc', chain.url, '--yes'])).data).toMatchObject({ delegate: 'ambire', previous: CALIBUR })
      expect((await runCli(['delegation', 'remove', '--rpc', chain.url, '--yes'])).data).toMatchObject({ contract: null, delegate: null, previous: AMBIRE })
      expect((await runCli(['delegation', 'show', '--rpc', chain.url])).data).toMatchObject({ state: 'none' })
    } finally {
      await chain.stop()
    }
  })

  test("show reads another account's delegation, including one ethnym didn't set", async () => {
    const { chain } = await setup()
    try {
      chain.setCode(VITALIK, designator('0x63c0c19a282a1B52b07dD5a65b58948A07DAE32B'))
      expect((await runCli(['delegation', 'show', VITALIK, '--rpc', chain.url])).data).toMatchObject({
        address: VITALIK,
        state: 'delegated',
        delegate: null,
        text: stringContaining("isn't one of ethnym's contracts"),
      })
    } finally {
      await chain.stop()
    }
  })
})
