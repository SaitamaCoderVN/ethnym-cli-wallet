import { render } from 'ink'
import { App } from './App'

export async function runTui(): Promise<void> {
  // The alternate screen keeps addresses and balances out of the terminal's
  // scrollback once the UI exits.
  const instance = render(<App />, { alternateScreen: true })
  await instance.waitUntilExit()
}
