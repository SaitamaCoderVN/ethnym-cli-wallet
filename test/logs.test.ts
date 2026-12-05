import { describe, expect, test } from 'bun:test'
import { mkdtempSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { parseEther, parseGwei } from 'viem'
import cli from '../src/cli'
import { logsOn, clearLogs, loadLogs, addLog, setLogSource } from '../src/lib/logs'
import { agentRequest, unwrap } from '../src/lib/agent/client'
import { serveAgent } from '../src/lib/agent/server'
import { addContact } from '../src/lib/contacts'
import { broadcast, executeSend, prepareSend } from '../src/lib/send'
import { addRpc, setLogs, setOfflineMode } from '../src/lib/settings-store'
import { database } from '../src/lib/store'
import { deleteWallet, importSecretWallet, resolveWallet, revealSecret } from '../src/lib/wallets'
import type { Wallet } from '../src/types/wallet'
import { ANVIL, ANVIL_KEY_1, ANVIL_PHRASE, useTempHome, VITALIK } from './helpers'
import { mockChain } from './mock-chain'

const home = useTempHome()
/** The log table's rows as stored. */
const logRows = () => (database().query('SELECT entry FROM logs ORDER BY id').all() as { entry: string }[]).map((r) => r.entry)

async function run(argv: string[]) {
  let stdout = ''
  let exit = 0
  await cli.serve([...argv, '--json'], { stdout: (s) => (stdout += s), exit: (c) => (exit = c) })
  return { exit, data: JSON.parse(stdout) }
}

describe('logs', () => {
  test('is off by default: nothing is written', async () => {
    expect(await logsOn()).toBe(false)
    await importSecretWallet({ secret: ANVIL_PHRASE, name: 'Anvil', password: 'pw' })
    await addContact({ name: 'Vitalik', address: VITALIK })
    expect(logRows()).toEqual([])
    expect(await loadLogs()).toEqual([])
  })

  test('once on, logs what is done, newest first, with no secrets', async () => {
    await setLogs(true)
    const added = await importSecretWallet({ secret: ANVIL_PHRASE, name: 'Anvil', password: 'pw' })
    const { wallet } = await resolveWallet()
    await revealSecret(wallet, 'pw')
    await setOfflineMode(true)
    // RPC URLs often carry an API key in their path: only the host is logged.
    await addRpc({ url: 'https://eth-mainnet.g.alchemy.com/v2/SECRETAPIKEY', chain: 'ethereum' })
    await addContact({ name: 'Vitalik', address: VITALIK })

    const entries = await loadLogs()
    expect(entries.map((e) => e.action)).toEqual(['contact.add', 'settings.change', 'settings.change', 'wallet.reveal-secret', 'wallet.import', 'logs.on'])
    expect(entries[4]).toMatchObject({ text: `Imported the wallet Anvil from a secret phrase: ${added.address}`, wallets: [ANVIL[0]], via: 'cli' })
    expect(entries[3]!.text).toBe(`Revealed the secret phrase of Anvil: ${ANVIL[0]}`)
    expect(entries[1]!.text).toBe('Added an RPC for ethereum: eth-mainnet.g.alchemy.com')
    expect(entries[0]!.text).toBe(`Added Vitalik to the address book: ${VITALIK}`)

    const raw = logRows()
    expect(raw).toHaveLength(6)
    expect(raw.join('\n')).not.toContain('SECRETAPIKEY')
    expect(raw.join('\n')).not.toContain('test test test')
    expect(raw.join('\n')).not.toContain('"pw"')

    expect(await loadLogs({ limit: 2 })).toHaveLength(2)
    expect((await loadLogs({ wallet: ANVIL[0] })).map((e) => e.action)).toEqual(['wallet.reveal-secret', 'wallet.import'])
  })

  test('logs sends with full addresses, and offline signatures as not sent', async () => {
    await importSecretWallet({ secret: ANVIL_PHRASE, name: 'Anvil', password: 'pw' })
    await setLogs(true)
    const chain = mockChain({ balances: { [ANVIL[0]]: parseEther('1') } })
    try {
      const { wallet } = await resolveWallet()
      const sent = await executeSend(await prepareSend({ wallet, chain: 'ethereum', rpcUrl: chain.url, to: VITALIK, asset: { kind: 'native' }, amount: '0.1' }), { password: 'pw' })
      expect((await loadLogs())[0]).toMatchObject({
        action: 'send',
        text: `Sent 0.1 ETH from Anvil to ${VITALIK}`,
        chain: 'ethereum',
        txHash: sent.hash,
        wallets: [ANVIL[0]],
      })
      // Broadcasting a transaction signed elsewhere, from a wallet saved here.
      await setOfflineMode(true)
      const offline = await executeSend(
        await prepareSend({ wallet, chain: 'ethereum', to: VITALIK, asset: { kind: 'native' }, amount: '0.2', offline: { nonce: 1, gas: 21000n, maxFeePerGas: parseGwei('20'), maxPriorityFeePerGas: parseGwei('1') } }),
        { password: 'pw' },
      )
      await setOfflineMode(false)
      await broadcast(offline.signedTransaction, { rpcUrl: chain.url })
      const [broadcasted, , signed] = await loadLogs()
      expect(broadcasted).toMatchObject({ action: 'broadcast', txHash: offline.hash, text: `Broadcast a transaction signed elsewhere, from ${ANVIL[0]} to ${VITALIK}` })
      expect(signed).toMatchObject({ action: 'sign', txHash: offline.hash, text: `Signed, offline and not sent: 0.2 ETH from Anvil to ${VITALIK}` })
    } finally {
      chain.stop()
    }
  })

  test('never mentions a hidden or Shamir wallet, or an address that is not saved here', async () => {
    await setLogs(true)
    const { wallet: saved } = await importSecretWallet({ secret: ANVIL_PHRASE, name: 'Anvil', password: 'pw' }).then(() => resolveWallet())
    const hidden = { ...saved, meta: { ...saved.meta, hasPassphrase: true } } as Wallet
    const shamir = { ...saved, meta: { ...saved.meta, type: 'shamir-shares' } } as unknown as Wallet
    await addLog({ action: 'send', text: 'from a hidden wallet', wallets: [hidden] })
    await addLog({ action: 'send', text: 'from a Shamir wallet', wallets: [saved, shamir] })
    await addLog({ action: 'agent.unlock', text: 'not saved here', wallets: [VITALIK] })
    await addLog({ action: 'agent.unlock', text: 'saved here', wallets: [ANVIL[0].toLowerCase()] })
    expect((await loadLogs()).map((e) => e.text)).toEqual(['saved here', `Imported the wallet Anvil from a secret phrase: ${ANVIL[0]}`, 'Turned logs on'])
    expect(logRows().join('\n')).not.toContain(VITALIK)
  })

  test('deleting a wallet is logged, after the wallet is gone', async () => {
    await importSecretWallet({ secret: ANVIL_PHRASE, name: 'Anvil', password: 'pw' })
    await setLogs(true)
    const { wallet } = await resolveWallet()
    await deleteWallet(wallet, 'pw')
    expect((await loadLogs())[0]).toMatchObject({ action: 'wallet.delete', text: `Deleted the wallet Anvil from this device: ${ANVIL[0]}` })
  })

  test('says where actions came from', async () => {
    await setLogs(true)
    setLogSource('mcp')
    try {
      await addContact({ name: 'Vitalik', address: VITALIK })
    } finally {
      setLogSource('cli')
    }
    expect((await loadLogs())[0]).toMatchObject({ action: 'contact.add', via: 'mcp' })
  })

  test('turning it off is its last entry; clearing leaves a note when on', async () => {
    await setLogs(true)
    await setLogs(true) // already on: nothing logged
    await setLogs(false)
    await addContact({ name: 'Vitalik', address: VITALIK }) // off: not logged
    expect((await loadLogs()).map((e) => e.action)).toEqual(['logs.off', 'logs.on'])
    expect(await clearLogs()).toBe(2)
    expect(logRows()).toEqual([])
    await setLogs(true)
    await clearLogs()
    expect((await loadLogs()).map((e) => e.text)).toEqual(['Cleared the logs (1 entry)'])
  })

  test('filters by wallet and limits, newest first', async () => {
    await setLogs(true)
    await importSecretWallet({ secret: ANVIL_PHRASE, name: 'Anvil', password: 'pw' })
    await importSecretWallet({ secret: ANVIL_KEY_1, name: 'Key', password: 'pw' })
    await addContact({ name: 'Vitalik', address: VITALIK })
    expect((await loadLogs({ wallet: ANVIL[1].toLowerCase() })).map((e) => e.action)).toEqual(['wallet.import'])
    expect((await loadLogs({ limit: 2 })).map((e) => e.action)).toEqual(['contact.add', 'wallet.import'])
    expect((await loadLogs({ wallet: ANVIL[0], limit: 5 })).map((e) => e.text)).toEqual([`Imported the wallet Anvil from a secret phrase: ${ANVIL[0]}`])
  })

  test.skipIf(process.platform === 'win32')('the agent logs unlocking and locking saved wallets only', async () => {
    await importSecretWallet({ secret: ANVIL_KEY_1, name: 'Key', password: 'pw' })
    await setLogs(true)
    const dir = mkdtempSync('/tmp/ethnym-t-')
    const socketPath = join(dir, 'agent.sock')
    await serveAgent({ socketPath })
    const ask = (request: Parameters<typeof agentRequest>[0]) => agentRequest(request, { socketPath })
    try {
      unwrap(await ask({ type: 'add', address: ANVIL[1], label: 'Key', privateKey: ANVIL_KEY_1, lifetimeSeconds: 3600, confirm: true }))
      unwrap(await ask({ type: 'remove-all' }))
      const [locked, unlocked] = await loadLogs()
      expect(unlocked).toMatchObject({ action: 'agent.unlock', via: 'agent', text: `Unlocked Key for agents, for 1 hour, asking at the desktop before each signature: ${ANVIL[1]}` })
      expect(locked).toMatchObject({ action: 'agent.lock', via: 'agent', text: `Locked Key in the agent: ${ANVIL[1]}` })
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })
})

describe('ethnym logs and ethnym settings logs', () => {
  test('turns it on, lists it, and clears it', async () => {
    expect((await run(['logs'])).data).toEqual({ on: false, entries: [] })
    expect((await run(['settings', 'logs', 'on'])).data).toMatchObject({ logs: true, cleared: null })
    await importSecretWallet({ secret: ANVIL_PHRASE, name: 'Anvil', password: 'pw' })
    const { data } = await run(['logs', '--wallet', 'Anvil'])
    expect(data).toMatchObject({ on: true, entries: [{ action: 'wallet.import', wallets: [ANVIL[0]], chain: null, txHash: null, explorerUrl: null, via: 'cli' }] })
    expect((await run(['settings', 'show'])).data.logs).toBe(true)
    expect((await run(['settings', 'logs', 'clear'])).data).toMatchObject({ cleared: 2 })
    expect((await run(['logs'])).data.entries).toMatchObject([{ action: 'logs.clear' }])
    expect((await run(['settings', 'logs', 'off'])).data.logs).toBe(false)
  })
})

void home
