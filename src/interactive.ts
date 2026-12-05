import type { InteractiveMode } from './lib/settings-store'

/**
 * The two interactive modes for people: the full-screen app, laid out like the
 * web wallet, and the menus, one question at a time. The menus can hand over
 * to the app. Loaded lazily, so CLI calls don't load React, Ink or the prompts.
 */
export async function runInteractive(mode: InteractiveMode): Promise<void> {
  const { setLogSource } = await import('./lib/logs')
  const { checkInBackground } = await import('./lib/update')
  await checkInBackground()
  if (mode === 'menu') {
    setLogSource('menu')
    const { runMenu } = await import('./menu')
    if ((await runMenu()) !== 'app') return
  }
  setLogSource('app')
  const { runTui } = await import('./tui/run')
  await runTui()
}
