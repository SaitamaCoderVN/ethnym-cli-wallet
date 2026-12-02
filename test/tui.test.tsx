import { expect, test } from 'bun:test'
import { render } from 'ink-testing-library'
import type { Balance, BalanceRequest } from '../src/lib/balance'
import { App } from '../src/tui/App'
import { VITALIK, useTempHome } from './helpers'

useTempHome()

const tick = () => new Promise((resolve) => setTimeout(resolve, 50))
const ENTER = '\r'
const DOWN = '\u001B[B'
const ESC = '\u001B'
const TAB = '\t'
const SHIFT_TAB = '\u001B[Z'

const fakeBalance = (req: BalanceRequest): Balance => ({
  address: VITALIK,
  ensName: 'vitalik.eth',
  chain: req.chain,
  chainId: 8453,
  symbol: 'ETH',
  balance: '1.5',
  wei: '1500000000000000000',
})

/**
 * Renders the app at a fixed terminal size. ink-testing-library reports no rows,
 * which makes Ink fall back to the real terminal's size, so both are pinned here.
 */
async function renderApp(columns: number, calls: BalanceRequest[] = []) {
  const instance = render(
    <App
      lookup={async (req) => {
        calls.push(req)
        return fakeBalance(req)
      }}
    />,
  )
  const resize = async (cols: number) => {
    Object.defineProperty(instance.stdout, 'columns', { value: cols, configurable: true })
    Object.defineProperty(instance.stdout, 'rows', { value: 40, configurable: true })
    instance.stdout.emit('resize')
    await tick()
  }
  await resize(columns)
  const press = async (...keys: string[]) => {
    for (const key of keys) {
      instance.stdin.write(key)
      await tick()
    }
  }
  return { ...instance, press, resize, frame: () => instance.lastFrame() ?? '' }
}

test('number keys switch pages and tab moves between panels', async () => {
  const app = await renderApp(100)
  expect(app.frame()).toContain('1 Home')
  expect(app.frame()).toContain('Create, import and switch between wallets.')

  await app.press(TAB)
  expect(app.frame()).toContain('Send ETH, tokens, NFTs or a raw transaction.')

  // Shift+Tab goes back, and wraps around from the first panel to the last.
  await app.press(SHIFT_TAB, SHIFT_TAB)
  expect(app.frame()).toContain('Address or ENS name')

  await app.press(ESC, '3')
  expect(app.frame()).toContain('Transactions sent from this wallet.')
  app.unmount()
})

test('looks up a balance on the chain picked in settings', async () => {
  const calls: BalanceRequest[] = []
  const app = await renderApp(100, calls)

  // Settings → Network → base (third in the list).
  await app.press('5', DOWN, DOWN, ENTER)
  expect(app.frame()).toContain('base (current)')
  expect(app.frame()).toContain('https://rpc.zxstim.com/rpc/base')

  // Home → Balances, which starts typing straight away.
  await app.press('1', TAB, TAB)
  expect(app.frame()).toContain('typing')
  await app.press('vitalik.eth', ENTER)

  expect(calls).toEqual([{ target: 'vitalik.eth', chain: 'base' }])
  expect(app.frame()).toContain(VITALIK)
  expect(app.frame()).toContain('1.5 ETH')
  app.unmount()
})

test('while typing, letters and digits go into the field instead of acting as shortcuts', async () => {
  const calls: BalanceRequest[] = []
  const app = await renderApp(100, calls)
  await app.press(SHIFT_TAB) // Balances

  // `2` would switch page and `q` would quit if they were shortcuts here.
  await app.press('2q', ENTER)
  expect(calls).toEqual([{ target: '2q', chain: 'ethereum' }])
  expect(app.frame()).toContain('1 Home')

  // Esc stops typing, so the same keys are shortcuts again.
  await app.press(ESC)
  expect(app.frame()).not.toContain('typing')
  await app.press('2')
  expect(app.frame()).toContain('Saved addresses to send to.')
  app.unmount()
})

test('enter goes back into the field after esc', async () => {
  const calls: BalanceRequest[] = []
  const app = await renderApp(100, calls)
  await app.press(SHIFT_TAB, ESC, ENTER, 'vitalik.eth', ENTER)
  expect(calls).toEqual([{ target: 'vitalik.eth', chain: 'ethereum' }])
  app.unmount()
})

test('panels sit side by side only when each fits a full address', async () => {
  const app = await renderApp(100)
  // Narrow: one panel at a time, with a row of panel tabs above it.
  expect(app.frame()).toContain('Create, import and switch between wallets.')
  expect(app.frame()).not.toContain('Send ETH, tokens, NFTs or a raw transaction.')

  await app.resize(160)
  const wide = app.frame()
  expect(wide).toContain('Create, import and switch between wallets.')
  expect(wide).toContain('Send ETH')
  expect(wide).toContain('Address or ENS name')

  // The full address fits on one line inside the Balances column.
  await app.press(SHIFT_TAB, 'vitalik.eth', ENTER)
  expect(app.frame()).toContain(VITALIK)
  app.unmount()
})

test('? lists the keys and keeps what was typed', async () => {
  const app = await renderApp(100)
  await app.press(SHIFT_TAB, 'vitalik', ESC, '?')
  expect(app.frame()).toContain('switch page')
  expect(app.frame()).not.toContain('vitalik')

  await app.press(ESC)
  expect(app.frame()).not.toContain('switch page')
  expect(app.frame()).toContain('vitalik')
  app.unmount()
})

// Paste, key repeat or a slow connection can deliver several keys in one read,
// before React re-renders. Each key must still see what the previous one did.
test('keys that arrive together still act in order', async () => {
  const app = await renderApp(100)
  // The menu has to be on screen first: keys can't reach a panel that hasn't rendered yet.
  await app.press('5', `${DOWN}${DOWN}${ENTER}`)
  expect(app.frame()).toContain('base (current)')

  // Ink splits a read at escape sequences, so this is two keys: Wallets → Balances → Send.
  // (Plain text such as "1\t" stays one string, since it may be pasted.)
  await app.press('1', `${SHIFT_TAB}${SHIFT_TAB}`)
  expect(app.frame()).toContain('Send ETH, tokens, NFTs or a raw transaction.')
  app.unmount()
})
