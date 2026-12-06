import { expect, test } from 'bun:test'
import { stripVTControlCharacters } from 'node:util'
import { Text } from 'ink'
import { render } from 'ink-testing-library'
import { WalletError } from '../src/lib/errors'
import { Form } from '../src/tui/components/Form'
import { useKeys } from '../src/tui/keys'
import { AppStateProvider, PanelContext, useAppState } from '../src/tui/state'
import { useTempHome } from './helpers'

useTempHome()

const tick = (ms = 60) => new Promise((resolve) => setTimeout(resolve, ms))
const panel = { active: true, setTyping: () => {}, setHint: () => {} }

function FailsOnKey() {
  const app = useAppState()
  useKeys(async () => {
    await tick(1)
    throw new WalletError('RPC_ERROR', 'The RPC is down', { hint: 'Try another RPC' })
  })
  return <Text>problem: {app.problem ?? 'none'}</Text>
}

test("an async key handler's failure shows on the problem line, instead of ending the app", async () => {
  const ui = render(
    <AppStateProvider>
      <FailsOnKey />
    </AppStateProvider>,
  )
  await tick()
  ui.stdin.write('x')
  await tick()
  expect(stripVTControlCharacters(ui.lastFrame() ?? '')).toContain('problem: The RPC is down. Try another RPC')
  ui.unmount()
})

test("a form shows why its async submit failed", async () => {
  const ui = render(
    <AppStateProvider>
      <PanelContext.Provider value={panel}>
        <Form
          fields={[{ key: 'name', label: 'Name', kind: 'text' }]}
          onSubmit={async () => {
            await tick(1)
            throw new WalletError('INVALID_INPUT', 'That name is taken')
          }}
        />
      </PanelContext.Provider>
    </AppStateProvider>,
  )
  await tick()
  ui.stdin.write('a')
  await tick()
  ui.stdin.write('\r')
  await tick()
  expect(stripVTControlCharacters(ui.lastFrame() ?? '')).toContain('That name is taken')
  ui.unmount()
})
