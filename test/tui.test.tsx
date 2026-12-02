import { describe, expect, test } from 'bun:test'
import { stripVTControlCharacters } from 'node:util'
import { render } from 'ink-testing-library'
import { parseEther } from 'viem'
import { addRpc, useRpc } from '../src/lib/settings-store'
import { importSecretWallet, loadWallets } from '../src/lib/wallets'
import { App } from '../src/tui/App'
import { ANVIL, ANVIL_PHRASE, useTempHome, VITALIK } from './helpers'
import { mockChain } from './mock-chain'

useTempHome()

const tick = (ms = 60) => new Promise((resolve) => setTimeout(resolve, ms))
const ENTER = '\r'
const DOWN = '\u001B[B'
const ESC = '\u001B'
const TAB = '\t'
const SHIFT_TAB = '\u001B[Z'
const USDC = '0xA0b86991c6218b36c1d19D4a2e9Eb0cE3606eB48'

/** Renders the app at a fixed terminal size, with a mock chain as mainnet's RPC. */
async function renderApp(columns = 100) {
  const chain = mockChain({
    balances: { [ANVIL[0]]: parseEther('1') },
    tokens: { [USDC]: { name: 'USD Coin', symbol: 'USDC', decimals: 6, balances: { [ANVIL[0]]: 2_500_000n } } },
  })
  await useRpc((await addRpc({ url: chain.url, chain: 'ethereum' })).id)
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
  const press = async (...keys: string[]) => {
    for (const key of keys) {
      instance.stdin.write(key)
      await tick()
    }
  }
  const waitFor = async (text: string, ms = 5000) => {
    const end = Date.now() + ms
    while (!frame().includes(text)) {
      if (Date.now() > end) throw new Error(`Timed out waiting for "${text}". Last frame:\n${frame()}`)
      await tick(30)
    }
  }
  return {
    ...instance,
    chain,
    frame,
    press,
    waitFor,
    resize,
    done: () => {
      instance.unmount()
      chain.stop()
    },
  }
}

/** Imports the Anvil phrase as the first (so selected) wallet. */
async function withAnvil() {
  await importSecretWallet({ secret: ANVIL_PHRASE, name: 'Anvil', password: 'pw' })
}

describe('the interactive UI', () => {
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
      app.done()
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
      app.done()
    }
  })

  test('sends ETH: review from the transaction itself, then sign', async () => {
    await withAnvil()
    process.env.ETHNYM_PASSWORD = 'pw'
    const app = await renderApp()
    try {
      await app.press(TAB)
      await app.waitFor('From Anvil on ethereum')
      await app.press(ENTER, VITALIK, ENTER, '0.1', ENTER, ENTER)
      await app.waitFor('Review')
      expect(app.frame()).toContain('Send 0.1 ETH')
      expect(app.frame()).toContain(`To: ${VITALIK}`)
      await app.press(ENTER)
      await app.waitFor('Confirmed')
      expect(app.chain.sent).toHaveLength(1)
    } finally {
      app.done()
    }
  })

  test('asks for the password when nothing else unlocks the wallet', async () => {
    await withAnvil()
    const app = await renderApp()
    try {
      await app.press(TAB, ENTER, VITALIK, ENTER, '0.1', ENTER, ENTER)
      await app.waitFor('Password for Anvil')
      await app.press('nope', ENTER)
      // A wrong password costs the keystore's full key derivation.
      await app.waitFor('Wrong password', 15_000)
      expect(app.chain.sent).toHaveLength(0)
    } finally {
      app.done()
    }
  }, 30_000)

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
      await app.press('c')
      await app.waitFor('Its secrets are forgotten')
    } finally {
      app.done()
    }
  })

  test('adds and deletes a contact', async () => {
    const app = await renderApp()
    try {
      await app.press('2', 'a')
      await app.waitFor('New contact')
      await app.press('Vitalik', ENTER, VITALIK, ENTER, ENTER, 'eth, founder', ENTER, ENTER)
      await app.waitFor(`Added Vitalik: ${VITALIK}`)
      expect(app.frame()).toContain('#eth #founder')
      await app.press('x')
      await app.waitFor('Press x again')
      await app.press('x')
      await app.waitFor('Deleted Vitalik')
    } finally {
      app.done()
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
      app.done()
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
      app.done()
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
      app.done()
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
      app.done()
    }
  })
})
