import { afterEach, describe, expect, test } from 'bun:test'
import { z } from 'incur'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { concat, encodeFunctionData, getAddress, type Hex, hexToNumber, keccak256, parseEther, parseGwei, size, slice } from 'viem'
import { generatePrivateKey, privateKeyToAccount } from 'viem/accounts'
import { agentRequest, unwrap } from '../src/lib/agent/client'
import { approvalProblems, describeTransaction } from '../src/lib/agent/describe'
import { serveAgent } from '../src/lib/agent/server'
import { loadTransactions } from '../src/lib/transactions'
import { loadLogs } from '../src/lib/logs'
import { safeAbi } from '../src/lib/safe/abi'
import { parseRef } from '../src/lib/safe/proposals'
import { APPROVE_HASH_SELECTOR, approvalCall, decodeApproval, packSignatures, plainSafeTx, safeTxHashes } from '../src/lib/safe/safe-tx'
import { newSafeSetup, predictSafeAddress } from '../src/lib/safe/setup'
import { addRpc, setLogs, selectRpc } from '../src/lib/settings-store'
import { importSecretWallet, loadWallets } from '../src/lib/wallets'
import { ANVIL, ANVIL_KEY_1, ANVIL_PHRASE, runCli, useTempHome, VITALIK } from './helpers'
import { mockChain } from './mock-chain'

useTempHome()

const USDC = '0xA0b86991c6218b36c1d19D4a2e9Eb0cE3606eB48'
const OWNERS = [ANVIL[0], ANVIL[1], ANVIL[2]]
/** A 2-of-3 Safe that's already deployed on the mock chain. */
const SAFE = predictSafeAddress(newSafeSetup({ owners: [...OWNERS], threshold: 2, saltNonce: 7n }))
/** The private key of ANVIL[2]. */
const ANVIL_KEY_2 = '0x5de4111afa1a4b94908f83103eb1f1706367c2e68ca870fc3fb9a804cdab365a'

const chains: ReturnType<typeof mockChain>[] = []
const homes: string[] = []
afterEach(async () => {
  for (const c of chains.splice(0)) await c.stop()
  for (const h of homes.splice(0)) rmSync(h, { recursive: true, force: true })
})

/** What safe pending prints. */
const Proposals = z.object({ proposals: z.unknown() })
/** What safe proposal prints: the proposal, described line by line. */
const Proposal = z.looseObject({ description: z.array(z.string()) })
/** What safe send, approve and reject print when the threshold isn't met yet: the link to pass on. */
const Shared = z.looseObject({ share: z.looseObject({ ref: z.string() }) })
/** What a command that sends prints: the transaction's hash, and the rest. */
const Sent = z.looseObject({ hash: z.unknown() })

function chainWithSafe() {
  const eth = mockChain({
    chainId: 1,
    safeContracts: true,
    balances: { [ANVIL[0]]: parseEther('1'), [ANVIL[1]]: parseEther('1'), [ANVIL[2]]: parseEther('1'), [SAFE]: parseEther('2') },
    tokens: { [USDC]: { name: 'USD Coin', symbol: 'USDC', decimals: 6, balances: { [SAFE]: 50_000_000n } } },
    safes: { [SAFE]: { owners: [...OWNERS], threshold: 2 } },
  })
  chains.push(eth)
  return eth
}

/** Switches to another device: its own ethnym folder, with one wallet and the mock chain as its RPC. */
async function device(secret: string, name: string, eth: ReturnType<typeof mockChain>) {
  const home = mkdtempSync(join(tmpdir(), 'ethnym-device-'))
  homes.push(home)
  process.env.ETHNYM_HOME = home
  process.env.ETHNYM_PASSWORD = 'pw'
  await importSecretWallet({ secret, name, password: 'pw' })
  await selectRpc((await addRpc({ url: eth.url, chain: 'ethereum' })).id)
}

/** Sends a raw transaction to the mock chain, as another app (or an attacker) would. */
async function sendRaw(eth: ReturnType<typeof mockChain>, key: Hex, to: string, data: Hex): Promise<Hex> {
  const account = privateKeyToAccount(key)
  const signed = await account.signTransaction({ chainId: 1, type: 'eip1559', to: getAddress(to), data, nonce: 50, gas: 200_000n, maxFeePerGas: parseGwei('20'), maxPriorityFeePerGas: parseGwei('1') })
  const response = await fetch(eth.url, { method: 'POST', body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'eth_sendRawTransaction', params: [signed] }) })
  return ((await response.json()) as { result: Hex }).result
}

describe('approvals carry the Safe transaction', () => {
  const tx = plainSafeTx({ to: VITALIK, value: parseEther('0.1') }, 3n)
  const { safeTxHash } = safeTxHashes(SAFE, 1, tx)

  test('reads back what it approves, and nothing that does not match', () => {
    const call = approvalCall(SAFE, 1, tx)
    expect(call.to).toBe(SAFE)
    expect(slice(call.data, 0, 4)).toBe(APPROVE_HASH_SELECTOR)
    expect(decodeApproval(1, SAFE, call.data)).toEqual({ safeTxHash, tx })
    // Another network or another Safe hashes differently: unreadable.
    expect(decodeApproval(8453, SAFE, call.data)?.tx).toBeNull()
    expect(decodeApproval(1, VITALIK, call.data)?.tx).toBeNull()
    // A bare approveHash says nothing about what it approves.
    const bare = encodeFunctionData({ abi: safeAbi, functionName: 'approveHash', args: [safeTxHash] })
    expect(decodeApproval(1, SAFE, bare)).toEqual({ safeTxHash, tx: null })
    // The hash of one transaction with another one appended.
    const other = approvalCall(SAFE, 1, { ...tx, value: parseEther('100') })
    expect(decodeApproval(1, SAFE, concat([slice(call.data, 0, 36), slice(other.data, 36)]))?.tx).toBeNull()
    expect(decodeApproval(1, SAFE, '0xa9059cbb')).toBeUndefined()
  })

  test('the agent describes approvals and refuses ones it cannot read', () => {
    const call = approvalCall(SAFE, 1, tx)
    const lines = describeTransaction({ chainId: 1, to: SAFE, data: call.data, value: 0n })
    expect(lines.join('\n')).toContain(`Approves a transaction of the Safe ${SAFE}`)
    expect(lines.join('\n')).toContain('Send 0.1 ETH')
    expect(approvalProblems({ chainId: 1, to: SAFE, data: call.data })).toEqual([])
    const bare = encodeFunctionData({ abi: safeAbi, functionName: 'approveHash', args: [safeTxHash] })
    expect(approvalProblems({ chainId: 1, to: SAFE, data: bare })[0]).toContain('without saying what that is')
    const delegatecall = approvalCall(SAFE, 1, { ...tx, operation: 1 })
    expect(approvalProblems({ chainId: 1, to: SAFE, data: delegatecall.data })[0]).toContain('delegatecalls')
  })

  test('packs approved owners as v=1 entries, sorted with ECDSA signatures', async () => {
    const account = privateKeyToAccount(ANVIL_KEY_1)
    const signature = await account.sign({ hash: safeTxHash })
    const packed = await packSignatures(safeTxHash, [{ signer: ANVIL[1], signature }], [ANVIL[2], ANVIL[0], ANVIL[0], ANVIL[1]])
    expect(size(packed)).toBe(3 * 65)
    // Sorted ascending: ANVIL[2] (0x3C44…), ANVIL[1] (0x7099…), ANVIL[0] (0xf39F…). ANVIL[1] keeps its ECDSA signature.
    expect(getAddress(slice(packed, 12, 32))).toBe(ANVIL[2])
    expect(hexToNumber(slice(packed, 64, 65))).toBe(1)
    expect(slice(packed, 65, 130)).toBe(signature)
    expect(getAddress(slice(packed, 130 + 12, 130 + 32))).toBe(ANVIL[0])
  })

  test('reads links in every form people paste', () => {
    const hash: Hex = `0x${'ab'.repeat(32)}`
    expect(parseRef(`base:${hash}`)).toEqual({ chain: 'base', txHash: hash })
    expect(parseRef(`  ethnym safe approve arbitrum-sepolia:${hash.toUpperCase().replace('0X', '0x')}\n`)).toEqual({ chain: 'arbitrum-sepolia', txHash: hash })
    expect(parseRef(`https://basescan.org/tx/${hash}`)).toEqual({ chain: 'base', txHash: hash })
    expect(parseRef(`see https://sepolia.etherscan.io/tx/${hash}#eventlog`)).toEqual({ chain: 'sepolia', txHash: hash })
    expect(parseRef(`https://etherscan.io/tx/${hash}`)).toEqual({ chain: 'ethereum', txHash: hash })
    expect(parseRef(hash)).toEqual({ chain: null, txHash: hash })
    expect(() => parseRef(`polygon:${hash}`)).toThrow('Unknown network')
    expect(() => parseRef('0x1234')).toThrow("isn't a link")
  })
})

describe('signing from several devices, on-chain', () => {
  test('proposes from one device, and the second signer runs it from the link', async () => {
    const eth = chainWithSafe()
    await device(ANVIL_PHRASE, 'Alice', eth)
    await setLogs(true)
    await runCli(['safe', 'import', SAFE, '--name', 'Team', '--chain', 'ethereum'])

    const proposed = await runCli(['safe', 'send', 'Team', '0.1', VITALIK, '--chain', 'ethereum', '--message', 'Rent, May', '--yes'])
    expect(proposed.exit).toBe(0)
    const approval = eth.sent.at(-1)!
    // Alice's logs: the import, then her approval, logged once.
    expect((await loadLogs()).slice(0, 2)).toMatchObject([
      { action: 'safe.approve', text: `Approved nonce 0 of the Safe ${SAFE} on-chain, as Alice: Send 0.1 ETH to ${VITALIK}`, txHash: approval.hash, wallets: [ANVIL[0]] },
      { action: 'safe.import', text: `Added the existing Safe Team: ${SAFE}, on ethereum` },
    ])
    expect(proposed.data).toMatchObject({
      mode: 'proposed',
      hash: null,
      approvals: [{ signer: ANVIL[0], hash: approval.hash, explorerUrl: `https://etherscan.io/tx/${approval.hash}` }],
      approvedBy: [ANVIL[0]],
      threshold: 2,
      share: { ref: `ethereum:${approval.hash}`, command: `ethnym safe approve ethereum:${approval.hash}`, explorerUrl: `https://etherscan.io/tx/${approval.hash}` },
    })
    // The approval went to the Safe, from Alice, and carries the whole transaction.
    expect(approval).toMatchObject({ from: ANVIL[0], to: SAFE, status: 'success' })
    expect(decodeApproval(1, SAFE, approval.data!)?.tx).toMatchObject({ to: VITALIK, value: parseEther('0.1'), nonce: 0n })
    expect(eth.safe(SAFE)!.nonce).toBe(0n)

    const pending = await runCli(['safe', 'pending'], Proposals)
    expect(pending.data.proposals).toMatchObject([{ safe: SAFE, nonce: '0', status: 'waiting', approvedBy: [ANVIL[0]], threshold: 2 }])

    // The second signer, on their own device, with only the explorer link and nothing saved.
    await device(ANVIL_KEY_1, 'Bob', eth)
    await setLogs(true)
    const read = await runCli(['safe', 'proposal', `https://etherscan.io/tx/${approval.hash}`], Proposal)
    expect(read.data).toMatchObject({ chain: 'ethereum', safe: SAFE, status: 'waiting', proposedBy: ANVIL[0], approvedBy: [ANVIL[0]] })
    expect(read.data.description).toContain('Send 0.1 ETH')
    expect(read.data.description).toContain(`To: ${VITALIK}`)
    // The message travels in the approval, so the link shows it.
    expect(read.data.description).toContain('Message: "Rent, May"')

    const before = eth.balanceOf(VITALIK)
    const ran = await runCli(['safe', 'approve', `ethereum:${approval.hash}`, '--yes'], Sent)
    expect(ran.data).toMatchObject({ mode: 'execute', status: 'success', executor: ANVIL[1], approvedBy: [ANVIL[0], ANVIL[1]], share: null })
    expect(eth.safe(SAFE)!.nonce).toBe(1n)
    expect(eth.balanceOf(VITALIK) - before).toBe(parseEther('0.1'))
    expect((await loadTransactions()).at(-1)).toMatchObject({ txHash: ran.data.hash, from: SAFE, to: VITALIK, type: 'native', nativeValue: parseEther('0.1').toString(), message: 'Rent, May' })
    expect((await loadLogs()).map((e) => e.action)).toEqual(['safe.execute', 'logs.on'])
    expect((await loadLogs())[0]).toMatchObject({ text: `Ran nonce 0 of the Safe ${SAFE}, paid by Bob: Send 0.1 ETH to ${VITALIK}`, txHash: ran.data.hash })

    const again = await runCli(['safe', 'approve', approval.hash])
    expect(again.data).toMatchObject({ code: 'SAFE_NONCE_USED' })
    expect((await runCli(['safe', 'pending'], Proposals)).data.proposals).toEqual([])
    expect((await runCli(['safe', 'pending', '--all'], Proposals)).data.proposals).toMatchObject([{ status: 'done' }])
  })

  test('rejects a proposal: the rejection needs the threshold, then the proposal can never run', async () => {
    const eth = chainWithSafe()
    await device(ANVIL_PHRASE, 'Alice', eth)
    await runCli(['safe', 'import', SAFE, '--name', 'Team', '--chain', 'ethereum'])
    const proposed = await runCli(['safe', 'send', 'Team', '25', VITALIK, '--token', USDC, '--chain', 'ethereum', '--yes'], Shared)
    expect(proposed.data).toMatchObject({ mode: 'proposed', amount: '25', symbol: 'USDC' })
    const link = proposed.data.share.ref

    // Bob reads the amount as USDC, read from the token itself, and rejects it.
    await device(ANVIL_KEY_1, 'Bob', eth)
    const read = await runCli(['safe', 'proposal', link], Proposal)
    expect(read.data.description.join('\n')).toContain('Token transfer: 25 USDC')
    const rejected = await runCli(['safe', 'reject', link, '--yes'], Shared)
    expect(rejected.data).toMatchObject({ mode: 'approve', nonce: '0', approvedBy: [ANVIL[1]], threshold: 2 })
    expect(decodeApproval(1, SAFE, eth.sent.at(-1)!.data!)?.tx).toMatchObject({ to: SAFE, value: 0n, data: '0x', nonce: 0n })

    // Carol completes the rejection: it runs, and uses up nonce 0.
    await device(ANVIL_KEY_2, 'Carol', eth)
    const rejection = await runCli(['safe', 'proposal', rejected.data.share.ref], Proposal)
    expect(rejection.data.description.join('\n')).toContain('Rejection: does nothing')
    const ran = await runCli(['safe', 'approve', rejected.data.share.ref, '--yes'])
    expect(ran.data).toMatchObject({ mode: 'execute', status: 'success' })
    expect(eth.safe(SAFE)!.nonce).toBe(1n)
    expect(eth.tokenBalanceOf(USDC, SAFE)).toBe(50_000_000n)
    expect((await runCli(['safe', 'approve', link, '--yes'])).data).toMatchObject({ code: 'SAFE_NONCE_USED' })
  })

  test('on a network where the Safe is not deployed, proposing deploys it first', async () => {
    const base = mockChain({ chainId: 8453, safeContracts: true, balances: { [ANVIL[0]]: parseEther('1') } })
    chains.push(base)
    const home = mkdtempSync(join(tmpdir(), 'ethnym-device-'))
    homes.push(home)
    process.env.ETHNYM_HOME = home
    process.env.ETHNYM_PASSWORD = 'pw'
    await importSecretWallet({ secret: ANVIL_PHRASE, name: 'Alice', password: 'pw' })
    await selectRpc((await addRpc({ url: base.url, chain: 'base' })).id)
    const created = await runCli(['safe', 'create', '--name', 'New', '--owner', OWNERS.join(','), '--threshold', '2', '--chain', 'base', '--yes'], z.looseObject({ address: z.string() }))
    const address = created.data.address
    // Funds for the Safe to send, as anyone could send them before it's deployed.
    expect((await runCli(['safe', 'send', 'New', '0.1', VITALIK, '--chain', 'base', '--yes'])).data).toMatchObject({ code: 'INSUFFICIENT_FUNDS' })
    const funded = mockChain({ chainId: 8453, safeContracts: true, balances: { [ANVIL[0]]: parseEther('1'), [address]: parseEther('1') } })
    chains.push(funded)
    await selectRpc((await addRpc({ url: funded.url, chain: 'base' })).id)

    const proposed = await runCli(['safe', 'send', 'New', '0.1', VITALIK, '--chain', 'base', '--yes'])
    expect(proposed.data).toMatchObject({ mode: 'proposed', deployed: true, approvedBy: [ANVIL[0]] })
    expect(funded.sent.map((t) => t.status)).toEqual(['success', 'success'])
    expect(funded.safe(address)).toMatchObject({ threshold: 2 })
    expect((await runCli(['safe', 'info', 'New'], z.object({ networks: z.unknown() }))).data.networks).toMatchObject([{ chain: 'base', deployed: true }])
  })

  test('checks every signer here can pay for their approval before deploying anything', async () => {
    const strict = predictSafeAddress(newSafeSetup({ owners: [...OWNERS], threshold: 3 }))
    const eth = mockChain({ chainId: 1, safeContracts: true, balances: { [ANVIL[0]]: parseEther('1'), [strict]: parseEther('1') } })
    chains.push(eth)
    await device(ANVIL_PHRASE, 'Alice', eth)
    await importSecretWallet({ secret: ANVIL_KEY_1, name: 'Bob', password: 'pw' })
    await runCli(['safe', 'create', '--name', 'Strict', '--owner', OWNERS.join(','), '--threshold', '3', '--chain', 'ethereum', '--yes'])
    const { data } = await runCli(['safe', 'send', 'Strict', '0.1', VITALIK, '--chain', 'ethereum', '--yes'], z.looseObject({ message: z.string() }))
    expect(data).toMatchObject({ code: 'INSUFFICIENT_FUNDS' })
    expect(data.message).toContain('Bob needs about')
    expect(eth.sent).toHaveLength(0)

    // No signer of the Safe on this device at all.
    await runCli(['safe', 'create', '--name', 'Theirs', '--owner', `${ANVIL[2]},${VITALIK}`, '--threshold', '1', '--chain', 'ethereum', '--yes'])
    expect((await runCli(['safe', 'send', 'Theirs', '0.1', VITALIK, '--chain', 'ethereum', '--yes'])).data).toMatchObject({ code: 'SAFE_THRESHOLD_NOT_MET' })
  })

  test("refuses links it can't trust: a stranger's proposal, a mismatched or bare approval", async () => {
    const eth = chainWithSafe()
    await device(ANVIL_KEY_1, 'Bob', eth)
    const tx = plainSafeTx({ to: VITALIK, value: parseEther('1') }, 0n)
    const call = approvalCall(SAFE, 1, tx)

    // A stranger can't approve (the Safe reverts), but the transaction exists, with a readable proposal in it.
    const stranger = await sendRaw(eth, generatePrivateKey(), SAFE, call.data)
    expect((await runCli(['safe', 'proposal', `ethereum:${stranger}`])).data).toMatchObject({ code: 'NOT_OWNER' })

    // An owner's approval of one hash carrying another transaction.
    const other = approvalCall(SAFE, 1, { ...tx, value: parseEther('0.01') })
    const mismatched = await sendRaw(eth, ANVIL_KEY_2, SAFE, concat([slice(call.data, 0, 36), slice(other.data, 36)]))
    expect((await runCli(['safe', 'proposal', `ethereum:${mismatched}`])).data).toMatchObject({ code: 'UNSAFE_TRANSACTION' })

    // A bare approveHash, as another app sends it.
    const bare = await sendRaw(eth, ANVIL_KEY_2, SAFE, slice(call.data, 0, 36))
    expect((await runCli(['safe', 'approve', `ethereum:${bare}`, '--yes'])).data).toMatchObject({ code: 'UNSAFE_TRANSACTION' })

    // Not an approval at all, and a transaction that isn't there.
    expect((await runCli(['safe', 'proposal', `ethereum:${keccak256('0x01')}`])).data).toMatchObject({ code: 'NOT_FOUND' })
  })

  test.skipIf(process.platform === 'win32')('without a terminal, a locked signer here approves from the link later, rather than stopping the send', async () => {
    const eth = chainWithSafe()
    await device(ANVIL_PHRASE, 'Alice', eth)
    await importSecretWallet({ secret: ANVIL_KEY_1, name: 'Bob', password: 'pw' })
    await runCli(['safe', 'import', SAFE, '--name', 'Team', '--chain', 'ethereum'])
    const { accountPrivateKey } = await import('../src/lib/account-key')
    await serveAgent()
    try {
      delete process.env.ETHNYM_PASSWORD
      // Neither can sign: both are named, with how to unlock them.
      const stuck = await runCli(['safe', 'send', 'Team', '0.1', VITALIK, '--chain', 'ethereum', '--yes'])
      expect(stuck.data).toMatchObject({ code: 'PASSWORD_REQUIRED', message: 'Alice and Bob need their password, and no other signer here can sign' })

      // Alice is unlocked in the agent, Bob isn't: she approves, and it waits for Bob.
      const alice = (await loadWallets()).find((w) => w.name === 'Alice')!
      unwrap(await agentRequest({ type: 'add', address: getAddress(alice.address), label: 'Alice', privateKey: await accountPrivateKey(alice, 'pw'), lifetimeSeconds: null, confirm: false }))
      const proposed = await runCli(['safe', 'send', 'Team', '0.1', VITALIK, '--chain', 'ethereum', '--yes'], Shared)
      expect(proposed.data).toMatchObject({ mode: 'proposed', approvedBy: [ANVIL[0]] })

      // With his password, Bob approves from the link, and that runs it.
      process.env.ETHNYM_PASSWORD = 'pw'
      const ran = await runCli(['safe', 'approve', proposed.data.share.ref, '--yes'])
      expect(ran.data).toMatchObject({ mode: 'execute', status: 'success', approvedBy: [ANVIL[0], ANVIL[1]] })
      expect(eth.safe(SAFE)!.nonce).toBe(1n)
    } finally {
      await agentRequest({ type: 'remove-all' })
    }
  })

  test.skipIf(process.platform === 'win32')('the agent signs approvals it can read, and the next signer finds them with a bare hash', async () => {
    const eth = chainWithSafe()
    await device(ANVIL_PHRASE, 'Alice', eth)
    await runCli(['safe', 'import', SAFE, '--name', 'Team', '--chain', 'ethereum'])
    const { accountPrivateKey } = await import('../src/lib/account-key')
    await serveAgent()
    try {
      const [wallet] = await loadWallets()
      unwrap(await agentRequest({ type: 'add', address: wallet!.address as Hex, label: wallet!.name, privateKey: await accountPrivateKey(wallet!, 'pw'), lifetimeSeconds: null, confirm: false }))
      delete process.env.ETHNYM_PASSWORD
      const proposed = await runCli(['safe', 'send', 'Team', '0.1', VITALIK, '--chain', 'ethereum', '--yes'])
      expect(proposed.data).toMatchObject({ mode: 'proposed', approvedBy: [ANVIL[0]] })

      // A bare approveHash is refused, whatever the caller says.
      const tx = plainSafeTx({ to: VITALIK, value: 1n }, 0n)
      const bare = encodeFunctionData({ abi: safeAbi, functionName: 'approveHash', args: [safeTxHashes(SAFE, 1, tx).safeTxHash] })
      const refused = await agentRequest({
        type: 'sign-transaction',
        address: ANVIL[0],
        transaction: (await import('viem')).serializeTransaction({ chainId: 1, type: 'eip1559', to: SAFE, data: bare, nonce: 9, gas: 60_000n, maxFeePerGas: 1n, maxPriorityFeePerGas: 1n }),
      } as never)
      expect(refused).toMatchObject({ ok: false, code: 'UNSAFE_TRANSACTION' })
    } finally {
      await agentRequest({ type: 'remove-all' })
    }
  })
})
