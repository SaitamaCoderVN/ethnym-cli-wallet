import { render } from 'ink'
import { disablePrompts } from '../lib/prompt'
import { App } from './App'

export async function runTui({ splash = true }: { splash?: boolean } = {}): Promise<void> {
  // Ink owns the terminal: lib code must not prompt on it.
  disablePrompts()
  // The alternate screen keeps addresses and balances out of the terminal's
  // scrollback once the UI exits.
  const instance = render(<App splash={splash} />, { alternateScreen: true })
  await instance.waitUntilExit()
}
