import { expect, test } from 'bun:test'
import { render } from 'ink-testing-library'
import type { BalanceRequest } from '../src/lib/balance'
import { App } from '../src/tui/App'
import { VITALIK } from './helpers'

const tick = () => new Promise((resolve) => setTimeout(resolve, 50))
const ENTER = '\r'
const DOWN = '\u001B[B'
const ESC = '\u001B'

test('looks up a balance on the selected chain', async () => {
  const calls: BalanceRequest[] = []
  const { stdin, lastFrame, unmount } = render(
    <App
      lookup={async (req) => {
        calls.push(req)
        return { address: VITALIK, ensName: 'vitalik.eth', chain: req.chain, chainId: 8453, symbol: 'ETH', balance: '1.5', wei: '1500000000000000000' }
      }}
    />,
  )
  await tick()
  expect(lastFrame()).toContain('Check balance')

  // Home → Switch chain → base (third in the list) → back home.
  stdin.write(DOWN)
  await tick()
  stdin.write(ENTER)
  await tick()
  stdin.write(DOWN)
  await tick()
  stdin.write(DOWN)
  await tick()
  stdin.write(ENTER)
  await tick()
  expect(lastFrame()).toContain('Switch chain (base)')

  // Home → Check balance → type a name → enter.
  stdin.write(ENTER)
  await tick()
  stdin.write('vitalik.eth')
  await tick()
  stdin.write(ENTER)
  await tick()

  expect(calls).toEqual([{ target: 'vitalik.eth', chain: 'base' }])
  const frame = lastFrame() ?? ''
  expect(frame).toContain(VITALIK)
  expect(frame).toContain('1.5 ETH')

  // Esc goes back home.
  stdin.write(ESC)
  await tick()
  expect(lastFrame()).toContain('Check balance')
  unmount()
})
