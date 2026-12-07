import { describe, expect, setDefaultTimeout, test } from 'bun:test'
import { stripVTControlCharacters } from 'node:util'
import { render } from 'ink-testing-library'
import { keccak256, parseEther } from 'viem'
import { encryptSecretPhrase } from '@/lib/ethnym-wallet'
import { forgetSessionSecrets } from '@/lib/session-secrets'
import { createShamirBackup, openShamirWallet, shamirWalletAccount } from '@/lib/shamir-wallet'
import { addContact } from '../src/lib/contacts'
import { addRpc, selectRpc } from '../src/lib/settings-store'
import { writeDoc } from '../src/lib/store'
import { setPollingInterval } from '../src/lib/network'
import { executeSend, prepareSend } from '../src/lib/send'
import { insertWallets } from '../src/lib/wallet-table'
import { newSafeSetup, predictSafeAddress } from '../src/lib/safe/setup'
import { addSafe } from '../src/lib/safe/safes'
import { importSecretWallet, loadWallets } from '../src/lib/wallets'
import { App } from '../src/tui/App'
import { ANVIL, ANVIL_KEY_1, ANVIL_PHRASE, SCREEN_WAIT_MS, SLOW_TEST_MS, useTempHome, VITALIK } from './helpers'
import { mockChain } from './mock-chain'

// Every test here drives the app through a whole flow.
setDefaultTimeout(SLOW_TEST_MS)

useTempHome()

const tick = (ms = 60) => new Promise((resolve) => setTimeout(resolve, ms))
const ENTER = '\r'
const DOWN = '\u001B[B'
const RIGHT = '\u001B[C'
const ESC = '\u001B'
const TAB = '\t'
const SHIFT_TAB = '\u001B[Z'
const USDC = '0xA0b86991c6218b36c1d19D4a2e9Eb0cE3606eB48'
const MINE = '0x1111111111111111111111111111111111111111'

/** Renders the app at a fixed terminal size, with a mock chain as mainnet's RPC. */
async function renderApp(columns = 100, extra: Parameters<typeof mockChain>[0] = {}) {
  const chain = mockChain({
    ...extra,
    balances: { [ANVIL[0]]: parseEther('1'), ...extra.balances },
    tokens: {
      [USDC]: { name: 'USD Coin', symbol: 'USDC', decimals: 6, balances: { [ANVIL[0]]: 2_500_000n } },
      [MINE]: { name: 'Mine', symbol: 'MINE', decimals: 18, balances: {} },
    },
  })
  await selectRpc((await addRpc({ url: chain.url, chain: 'ethereum' })).id)
  const instance = render(<App />)
  const resize = async (cols: number) => {
    // ink-testing-library reports no rows, which makes Ink fall back to the real terminal's size.
    Object.defineProperty(instance.stdout, 'columns', { value: cols, configurable: true })
    Object.defineProperty(instance.stdout, 'rows', { value: 50, configurable: true })
    instance.stdout.emit('resize')
    await tick()
  }
  await resize(columns)
  const frame = () => stripVTControlCharacters(instance.lastFrame() ?? '')
  // The frame's text without panel borders or line breaks: sentences wrap.
  const flat = () =>
    frame()
      .split('\n')
      .map((line) => line.replace(/^\s*[│╭╰]?\s?/, '').replace(/\s*[│╮╯]?\s*$/, ''))
      .filter(Boolean)
      .join(' ')
  const press = async (...keys: string[]) => {
    for (const key of keys) {
      instance.stdin.write(key)
      await tick()
    }
  }
  const waitFor = async (text: string) => {
    const end = Date.now() + SCREEN_WAIT_MS
    while (!frame().includes(text)) {
      if (Date.now() > end) throw new Error(`Timed out waiting for "${text}". Last frame:\n${frame()}`)
      await tick(30)
    }
  }
  return {
    ...instance,
    chain,
    frame,
    flat,
    press,
    waitFor,
    resize,
    done: async () => {
      instance.unmount()
      await chain.stop()
    },
  }
}

/** Imports the Anvil phrase as the first (so selected) wallet. */
async function withAnvil() {
  await importSecretWallet({ secret: ANVIL_PHRASE, name: 'Anvil', password: 'pw' })
}

describe('the interactive UI', () => {
  test('the header starts with the one-line logo', async () => {
    const app = await renderApp()
    try {
      expect(app.frame().split('\n')[0]).toStartWith(' ≡  ETHnym')
    } finally {
      await app.done()
    }
  })

  test('number keys switch pages, tab moves between panels, and forms take letters and digits', async () => {
    const app = await renderApp()
    try {
      await app.waitFor('No wallets yet')
      await app.press('2')
      await app.waitFor('No contacts yet')
      await app.press('1', 'n')
      await app.waitFor('New wallet')
      // `2` would switch page and `q` would quit if they were shortcuts here.
      await app.press('2q')
      expect(app.frame()).toContain('2q')
      expect(app.frame()).toContain('typing')
      await app.press(ESC)
      await app.waitFor('No wallets yet')
      await app.press(SHIFT_TAB)
      await app.waitFor('Select a wallet, or press l')
    } finally {
      await app.done()
    }
  })

  test('imports a wallet, selects it and shows its balances', async () => {
    const app = await renderApp()
    try {
      await app.press('i')
      await app.waitFor('Import a wallet')
      await app.press(ENTER, 'Anvil', ENTER, ANVIL_PHRASE, ENTER, 'pw', ENTER, 'pw', ENTER)
      await app.waitFor(`Imported Anvil: ${ANVIL[0]}`)
      await app.waitFor('Anvil ✓')
      expect(app.frame()).toContain(ANVIL[0])
      await app.press(SHIFT_TAB)
      await app.waitFor('1 ETH')
      await app.waitFor('2.5 USDC')
    } finally {
      await app.done()
    }
  })

  test('sends ETH: review from the transaction itself, then sign', async () => {
    await withAnvil()
    process.env.ETHNYM_PASSWORD = 'pw'
    const app = await renderApp()
    try {
      await app.press(TAB)
      await app.waitFor('From Anvil on ethereum')
      await app.press(ENTER, VITALIK, ENTER, '0.1', ENTER, 'gm', ENTER, ENTER)
      await app.waitFor('Review')
      expect(app.frame()).toContain('Send 0.1 ETH')
      expect(app.frame()).toContain(`To: ${VITALIK}`)
      expect(app.frame()).toContain('Message: "gm"')
      expect(app.frame()).toContain('Anyone can read the message, on-chain, for good.')
      await app.press(ENTER)
      await app.waitFor('It was mined, and succeeded.')
      expect(app.chain.sent).toHaveLength(1)
    } finally {
      await app.done()
    }
  })

  test('a send waiting to be mined: s sends it again with a higher fee, and the speed-up is confirmed', async () => {
    await withAnvil()
    process.env.ETHNYM_PASSWORD = 'pw'
    setPollingInterval(20)
    const app = await renderApp(100, { mempool: true })
    try {
      await app.press(TAB)
      await app.waitFor('From Anvil on ethereum')
      await app.press(ENTER, VITALIK, ENTER, '0.1', ENTER, ENTER, ENTER)
      await app.waitFor('Review')
      await app.press(ENTER)
      await app.waitFor('Waiting for it to be mined')
      expect(app.frame()).toContain(`Sent: ${app.chain.sent[0]!.hash}`)
      await app.press('s')
      await app.waitFor('Speeds up')
      expect(app.frame()).toContain('with its nonce (0) and a higher fee')
      await app.press(ENTER)
      await app.waitFor('Sped up:')
      const faster = app.chain.sent[1]!.hash
      expect(app.chain.mempoolHashes()).toEqual([faster])
      app.chain.mine()
      await app.waitFor(`Transaction: ${faster}`)
    } finally {
      await app.done()
      setPollingInterval(undefined)
    }
  })

  test('Outgoing lists a pending send first; c cancels it', async () => {
    await withAnvil()
    process.env.ETHNYM_PASSWORD = 'pw'
    const app = await renderApp(100, { mempool: true })
    try {
      const { wallet } = await (await import('../src/lib/wallets')).resolveWallet()
      await executeSend(await prepareSend({ wallet, chain: 'ethereum', to: VITALIK, asset: { kind: 'native' }, amount: '0.1' }), {}, { wait: false })
      await app.press('3')
      await app.waitFor('Pending')
      expect(app.frame()).toContain(`0.1 ETH from Anvil to ${VITALIK}`)
      await app.press('c')
      await app.waitFor('Cancels')
      await app.press(ENTER)
      await app.waitFor('Sent 0 ETH from Anvil to itself in place of')
      await app.waitFor('sent 2 times')
      expect(app.chain.sent[1]).toMatchObject({ to: ANVIL[0], value: 0n, nonce: 0 })
    } finally {
      await app.done()
    }
  })

  test('sends a message on its own: 0 ETH with the text', async () => {
    await withAnvil()
    process.env.ETHNYM_PASSWORD = 'pw'
    const app = await renderApp()
    try {
      await app.press(TAB)
      await app.waitFor('From Anvil on ethereum')
      // ETH, Token, NFT, Message: three to the right.
      await app.press(RIGHT, RIGHT, RIGHT, ENTER, VITALIK, ENTER, 'gm', ENTER, ENTER)
      await app.waitFor('Review')
      expect(app.frame()).toContain('Send 0 ETH')
      expect(app.frame()).toContain('Message: "gm"')
      await app.press(ENTER)
      await app.waitFor('It was mined, and succeeded.')
      expect(app.chain.sent[0]).toMatchObject({ to: VITALIK, value: 0n })
    } finally {
      await app.done()
    }
  })

  test('delegation: the three contracts with their descriptions, then delegate, switch and remove', async () => {
    await withAnvil()
    process.env.ETHNYM_PASSWORD = 'pw'
    const app = await renderApp()
    try {
      await app.press('7')
      await app.waitFor('Now: No delegation: a plain account')
      expect(app.frame()).toContain('Simple7702Account by the Ethereum Foundation')
      expect(app.frame()).toContain('Calibur by Uniswap Labs')
      expect(app.frame()).toContain('AmbireAccount7702 by Ambire')
      expect(app.frame()).toContain('0x000000005c84F8Fd50b21CAC312528A64437030e')
      // The selected one's details.
      expect(app.frame()).toContain('no upgrades and no storage')
      await app.press(DOWN)
      await app.waitFor('A signed batch (ERC-7821) can name the one wallet')
      await app.press(ENTER)
      await app.waitFor('Review')
      expect(app.frame()).toContain(`Delegation (EIP-7702): ${ANVIL[0]} runs the code of Calibur`)
      expect(app.frame()).toContain('For Ethereum (chain 1) only, authorization nonce 1')
      await app.press(ENTER)
      await app.waitFor('to Calibur on Ethereum')
      expect(app.chain.codeOf(ANVIL[0])).toBe('0xef0100000000005c84f8fd50b21cac312528a64437030e')
      await app.press('x')
      await app.waitFor('Delegates to Calibur by Uniswap Labs')
      expect(app.frame()).toContain('(current)')
      await app.press(DOWN, ENTER)
      await app.waitFor('Replaces: Calibur by Uniswap Labs')
      await app.press(ENTER)
      await app.waitFor(') to AmbireAccount7702')
      await app.press('x')
      await app.waitFor('Delegates to AmbireAccount7702')
      await app.press('r')
      await app.waitFor('Afterwards the account is a plain account again, with no code.')
      await app.press(ENTER)
      await app.waitFor("Removed Anvil's delegation on Ethereum")
      expect(app.chain.codeOf(ANVIL[0])).toBe('0x')
    } finally {
      await app.done()
    }
  })

  test('gas station: set it in Settings, then it pays for a delegation and a send', async () => {
    await withAnvil()
    await importSecretWallet({ secret: ANVIL_KEY_1, name: 'Second', password: 'pw' })
    process.env.ETHNYM_PASSWORD = 'pw'
    const app = await renderApp(100, { balances: { [ANVIL[0]]: parseEther('0.5'), [ANVIL[1]]: parseEther('1') } })
    try {
      // Settings, its fifth panel.
      await app.press('5', TAB, TAB, TAB, TAB)
      await app.waitFor('Gas station: none')
      await app.press(DOWN, ENTER)
      await app.waitFor('is the gas station now')
      // The wallet list reloads after the message shows.
      await app.waitFor('Second (gas station)')

      await app.press('7')
      await app.waitFor('Network fee paid by: Anvil')
      await app.press('g')
      await app.waitFor('Network fee paid by: the gas station, Second')
      await app.press(DOWN, ENTER)
      await app.waitFor('Review')
      expect(app.frame()).toContain(`Sent and paid for by the gas station, Second (${ANVIL[1]})`)
      expect(app.frame()).toContain('authorization nonce 0')
      await app.press(ENTER)
      await app.waitFor('to Calibur on Ethereum')
      expect(app.flat()).toContain(`The gas station, Second (${ANVIL[1]}), sent it and paid the network fee.`)
      expect(app.chain.sent[0]).toMatchObject({ from: ANVIL[1], to: ANVIL[0] })

      // Both passwords typed: neither signs without one now.
      delete process.env.ETHNYM_PASSWORD
      await app.press('x', '1', TAB)
      await app.waitFor('From Anvil on ethereum')
      // Send ETH, to, amount, no message, normal speed, then the gas station pays.
      await app.press(ENTER, VITALIK, ENTER, '0.1', ENTER, ENTER, ENTER, RIGHT, ENTER)
      await app.waitFor('Review')
      expect(app.frame()).toContain(`Runs a batch signed by ${ANVIL[0]}, through its delegation to`)
      expect(app.frame()).toContain(`Only ${ANVIL[1]} can send it, until`)
      expect(app.frame()).toContain('Password for the gas station, Second')
      await app.press('pw', ENTER, 'pw', ENTER)
      await app.waitFor('It was mined, and succeeded.')
      expect(app.flat()).toContain(`The gas station, Second (${ANVIL[1]}), sent it and paid the network fee.`)
      expect(app.chain.balanceOf(ANVIL[0])).toBe(parseEther('0.4'))
      expect(app.chain.sent[1]).toMatchObject({ from: ANVIL[1], to: ANVIL[0] })
    } finally {
      await app.done()
    }
  })

  test('creates a Safe, then sends from it: the first send deploys it', async () => {
    await withAnvil()
    await importSecretWallet({ secret: ANVIL_KEY_1, name: 'Second', password: 'pw' })
    process.env.ETHNYM_PASSWORD = 'pw'
    const safe = predictSafeAddress(newSafeSetup({ owners: [ANVIL[0], ANVIL[1], ANVIL[2]], threshold: 2 }))
    const app = await renderApp(100, { safeContracts: true, balances: { [safe]: parseEther('1') } })
    try {
      await app.press('6')
      await app.waitFor('No Safe accounts yet')
      await app.press('n')
      await app.waitFor('New Safe account')
      await app.press('Team', ENTER, `Anvil, Second, ${ANVIL[2]}`, ENTER, '2', ENTER, ENTER, ENTER)
      await app.waitFor('Create it?')
      // The full address, before anything is saved.
      expect(app.frame()).toContain('- Ethereum, available')
      expect(app.frame()).toContain(`  ${safe}`)
      expect(app.frame()).toContain('2 out of 3 signers')
      await app.press(ENTER)
      await app.waitFor('Created Team.')
      expect(app.frame()).toContain(`  ${safe}`)
      expect(app.frame()).toContain('Ethereum: not deployed yet')

      await app.press(TAB, ENTER, ENTER, VITALIK, ENTER, '0.1', ENTER, ENTER)
      await app.waitFor('Sign and send?')
      expect(app.frame()).toContain('Send 0.1 ETH')
      expect(app.frame()).toContain('This also deploys the Safe on Ethereum.')
      await app.press(ENTER)
      await app.waitFor('It was mined, and succeeded.')
      expect(app.chain.safe(safe)?.nonce).toBe(1n)
      expect(app.chain.balanceOf(VITALIK)).toBe(parseEther('0.1'))
    } finally {
      await app.done()
    }
  })

  test('short of signers, a Safe send is proposed: approved on-chain, with a link to share, and listed under Pending', async () => {
    await withAnvil()
    process.env.ETHNYM_PASSWORD = 'pw'
    const safe = predictSafeAddress(newSafeSetup({ owners: [ANVIL[0], ANVIL[1], ANVIL[2]], threshold: 2, saltNonce: 9n }))
    await addSafe({ name: 'Team', address: safe, setup: null, networks: { ethereum: { status: 'deployed' } } })
    const app = await renderApp(100, { safeContracts: true, balances: { [safe]: parseEther('1') }, safes: { [safe]: { owners: [ANVIL[0], ANVIL[1], ANVIL[2]], threshold: 2 } } })
    try {
      await app.press('6')
      await app.waitFor('Team')
      await app.press(TAB, ENTER, ENTER, VITALIK, ENTER, '0.1', ENTER, ENTER)
      await app.waitFor('Approve it on-chain?')
      expect(app.frame()).toContain('This device has 1 of the 2 signatures it needs')
      expect(app.frame()).toContain('Anvil approves it on-chain, paying up to')
      await app.press(ENTER)
      await app.waitFor('It has 1 of the 2 approvals it needs.')
      const approval = app.chain.sent.at(-1)!
      expect(app.frame()).toContain(`  ethereum:${approval.hash}`)
      expect(app.chain.safe(safe)?.nonce).toBe(0n)

      await app.press('x', TAB)
      await app.waitFor('Nonce 0 · 1 of 2')
      expect(app.frame()).toContain('waiting for approvals')
      await app.press(ENTER)
      await app.waitFor('a approve · r reject · c copy link · esc back')
      expect(app.frame()).toContain('Approvals: 1 of 2 needed')
      expect(app.frame()).toContain(`[x] Anvil  ${ANVIL[0]}`)
      expect(app.frame()).toContain(`[ ] ${ANVIL[1]}`)
    } finally {
      await app.done()
    }
  })

  test('asks for the password when nothing else unlocks the wallet', async () => {
    await withAnvil()
    const app = await renderApp()
    try {
      await app.press(TAB, ENTER, VITALIK, ENTER, '0.1', ENTER, ENTER, ENTER)
      await app.waitFor('Password for Anvil')
      await app.press('nope', ENTER)
      // A wrong password costs the keystore's full key derivation.
      await app.waitFor('Wrong password')
      expect(app.chain.sent).toHaveLength(0)
    } finally {
      await app.done()
    }
  })

  test('browses more accounts of a phrase on any path, with balances, and saves the picked ones', async () => {
    await withAnvil()
    const app = await renderApp(140)
    try {
      await app.waitFor('Anvil ✓')
      await app.press('a')
      await app.waitFor('More accounts of Anvil')
      await app.press('pw', ENTER)
      await app.waitFor("Standard m/44'/60'/0'/0/{n}")
      // The first account has the mock chain's 1 ETH, and is already saved.
      await app.waitFor('1 ETH · 0 sent')
      expect(app.frame()).toMatch(/✓ Account 1 .*0xf39Fd6e51aad88F6F4ce6aB8827279cffFb92266 .* saved/)
      await app.press(DOWN, ' ', DOWN, ' ', ENTER)
      await app.waitFor('Saved Anvil · Account 2, Anvil · Account 3')
      expect((await loadWallets()).map((w) => w.address)).toEqual([ANVIL[0], ANVIL[1], ANVIL[2]])

      await app.press('p')
      await app.waitFor("Ledger Live m/44'/60'/{n}'/0/0")
      await app.waitFor('Ledger Live 2')
      await app.press('g', '7', ENTER)
      await app.waitFor('accounts 7-16')
      await app.press(ENTER)
      await app.waitFor('Saved Anvil · Ledger Live 7')
      await app.press(ESC)
      await app.waitFor('Anvil · Ledger Live 7 ✓')
    } finally {
      await app.done()
    }
  })

  test('opens a hidden wallet for the session only', async () => {
    await withAnvil()
    const app = await renderApp()
    try {
      await app.waitFor('Anvil ✓')
      await app.press('h')
      await app.waitFor('Open a hidden wallet')
      await app.press('pw', ENTER, 'secret words', ENTER)
      await app.waitFor('open for this session')
      expect(app.frame()).toContain('Anvil · Hidden')
      expect(await loadWallets()).toHaveLength(1)
      // The key handler catches up with the new session a moment after it shows; slow CI machines lost the race.
      await tick(250)
      await app.press('c')
      await app.waitFor('Its secrets are forgotten')
    } finally {
      await app.done()
    }
  })

  test('adds and deletes a contact', async () => {
    const app = await renderApp()
    try {
      await app.press('2', 'a')
      await app.waitFor('New contact')
      await app.press('Vitalik', ENTER, VITALIK, ENTER, ENTER, 'eth, founder', ENTER, ENTER)
      await app.waitFor(`Added Vitalik (${VITALIK}) to the address book`)
      expect(app.frame()).toContain('#eth #founder')
      await app.press('x')
      await app.waitFor('Press x again')
      await app.press('x')
      await app.waitFor('Deleted Vitalik')
    } finally {
      await app.done()
    }
  })

  test('logs: off until turned on, then list what is done here', async () => {
    await withAnvil()
    const app = await renderApp()
    try {
      await app.press('3', TAB, TAB)
      await app.waitFor('Logs are off.')
      await app.press('t')
      await app.waitFor('Logs are on')
      await app.waitFor('Turned logs on')
      expect(app.frame()).toContain('Anvil')
      await addContact({ name: 'Vitalik', address: VITALIK })
      await app.press('2', '3', TAB, TAB)
      await app.waitFor(`Added Vitalik to the address book: ${VITALIK}`)
      await app.press('x')
      await app.waitFor('Delete all 2 entries? Press x again.')
      await app.press('x')
      await app.waitFor('Deleted 2 log entries.')
      await app.waitFor('Cleared the logs (2 entries)')
      await app.press('t')
      await app.waitFor('Logs are off: nothing new is logged')
    } finally {
      await app.done()
    }
  })

  test('settings: default chain and offline mode show in the header', async () => {
    const app = await renderApp()
    try {
      await app.press('5')
      await app.waitFor('ethereum (current)')
      // Keys in one read still act in order: the cursor reaches base before enter.
      await app.press(`${DOWN}${DOWN}${ENTER}`)
      await app.waitFor('base (current)')
      expect(app.frame()).toContain('base · rpc.zxstim.com')
      await app.press('f')
      await app.waitFor('Offline mode: on')
      expect(app.frame().split('\n')[0]).toContain('offline')
    } finally {
      await app.done()
    }
  })

  test("settings: the RPC panel shows the free calls left today, from the RPC's last answer", async () => {
    const app = await renderApp()
    try {
      writeDoc('rpc-usage', { free: { [new URL(app.chain.url).host]: { remaining: 8766, limit: 10000, seenAt: Date.now() } } })
      await app.press('5', TAB)
      await app.waitFor('8,766 of 10,000 free calls left today')
    } finally {
      await app.done()
    }
  })

  test('settings: the RPC panel shows the zxstim-rpc account, its credits and, on v, the key; L signs out', async () => {
    await withAnvil()
    const apiKey = `0x${'ab'.repeat(32)}` as const
    const app = await renderApp()
    try {
      writeDoc('rpc-account', { address: ANVIL[0], accountId: `0x${'01'.repeat(32)}`, keyIndex: 0, apiKey, viewKey: `0x${'02'.repeat(32)}`, signedInAt: new Date().toISOString() })
      writeDoc('rpc-usage', { credits: { [keccak256(apiKey)]: { remaining: 49_123, seenAt: Date.now() } } })
      await app.press('5', TAB)
      await app.waitFor('49,123 credits left')
      expect(app.frame()).toContain(`zxstim-rpc account: Anvil ${ANVIL[0]}`)
      expect(app.frame()).not.toContain(apiKey)
      await app.press('v')
      await app.waitFor(apiKey)
      expect(app.frame()).toContain('the RPC URL is https://rpc.zxstim.com/rpc/ethereum/ then the key')
      await app.press('L')
      await app.waitFor('Signed out')
      await app.waitFor('l signs in with the selected wallet')
      expect(app.frame()).not.toContain(apiKey)
    } finally {
      await app.done()
    }
  })

  test('o logs out: the wallet stays saved but is no longer selected', async () => {
    await withAnvil()
    const app = await renderApp()
    try {
      await app.waitFor('Anvil ✓')
      await app.press('o')
      await app.waitFor('no wallet selected')
      expect(await loadWallets()).toHaveLength(1)
    } finally {
      await app.done()
    }
  })

  test('panels sit side by side only when each fits a full address', async () => {
    const app = await renderApp(100)
    try {
      await app.waitFor('No wallets yet')
      expect(app.frame()).not.toContain('Select a wallet in Wallets to send')
      await app.resize(160)
      await app.waitFor('Select a wallet in Wallets to send')
      expect(app.frame()).toContain('No wallets yet')
    } finally {
      await app.done()
    }
  })

  test('? lists the keys', async () => {
    const app = await renderApp()
    try {
      await app.press('?')
      await app.waitFor('switch page')
      await app.press(ESC)
      await app.waitFor('No wallets yet')
      expect(app.frame()).not.toContain('switch page')
    } finally {
      await app.done()
    }
  })

  test('adds a custom token from Balances', async () => {
    await withAnvil()
    const app = await renderApp()
    try {
      await app.press(SHIFT_TAB)
      await app.waitFor('2.5 USDC')
      await app.press('a')
      await app.waitFor('Add a token on ethereum')
      await app.press(MINE, ENTER)
      await app.waitFor('Added Mine (MINE)')
      await app.waitFor('0 MINE')
    } finally {
      await app.done()
    }
  })

  test('offers to upgrade wallets saved by an older app', async () => {
    const legacy = { ...encryptSecretPhrase(ANVIL_PHRASE, 'pw', 'Old'), meta: { type: 'password-keystore-seedphrase', umVersion: '0.0.1', note: '' } }
    insertWallets([legacy])
    const app = await renderApp()
    try {
      await app.waitFor('saved by an older app')
      await app.press('m')
      await app.waitFor('Upgraded 1 wallets')
      expect((await loadWallets())[0]?.meta).toMatchObject({ walletVersion: 1, type: 'secret-phrase' })
    } finally {
      await app.done()
    }
  })

  test('opens Shamir shares for the session and switches its accounts', async () => {
    const backup = await createShamirBackup(128, { groupThreshold: 1, groups: [{ threshold: 2, count: 3 }] })
    const [one, , three] = backup.groups[0]!
    const check = await openShamirWallet([one!, three!], '', 'x')
    const second = shamirWalletAccount(check, 1).address
    forgetSessionSecrets(check.id)
    const app = await renderApp()
    try {
      await app.press('s')
      await app.waitFor('Open with Shamir shares')
      await app.press(one!, ENTER)
      await app.waitFor('Share 2')
      await app.press(three!, ENTER)
      await app.waitFor('Groups: 1 of 1 needed')
      await app.press(ENTER, ENTER)
      // SLIP-39 runs PBKDF2 four times per combine.
      await app.waitFor(backup.address)
      expect(app.frame()).toContain('Shamir wallet open for this session')
      await app.press(']')
      await app.waitFor(second)
      expect(await loadWallets()).toEqual([])
    } finally {
      await app.done()
    }
  })
})
