import type { InteractiveMode } from './lib/settings-store'

/**
 * The two interactive modes for people: the full-screen app, laid out like the
 * web wallet, and the menus, one question at a time. The menus can hand over
 * to the app. Loaded lazily, so CLI calls don't load React, Ink or the prompts.
 */
export async function runInteractive(mode: InteractiveMode): Promise<void> {
  if (mode === 'menu') {
    const { runMenu } = await import('./menu')
    if ((await runMenu()) !== 'app') return
  }
  const { runTui } = await import('./tui/run')
  // The menus already showed the logo.
  await runTui({ splash: mode !== 'menu' })
}
