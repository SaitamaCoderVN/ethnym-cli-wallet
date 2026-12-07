import { Cli, z } from 'incur'
import { registerAssetCommands } from './commands/assets'
import { backup } from './commands/backup'
import { registerDecodeCommands } from './commands/decode'
import { keystore, shamir } from './commands/backup-tools'
import { delegation } from './commands/delegation'
import { registerSendCommands } from './commands/send'
import { registerSettingsCommands } from './commands/settings'
import { safe } from './commands/safe'
import { registerUnlockCommands } from './commands/unlock'
import { registerUpdateCommands } from './commands/update'
import { wallet } from './commands/wallet'
import { renderHelp } from './help'
import { WalletError } from './lib/errors'
import { isServingMcp } from './lib/input'
import { createSpinner, type Spinner, withProgress } from './lib/progress'
import { VERSION } from './version'

const cli = Cli.create('ethnym', {
  version: VERSION,
  description: 'ETHnym wallet for humans and agents. Run with no arguments in a terminal to open the interactive UI; `ethnym help` lists every command.',
  // incur's updater polls the npm registry in the background and runs
  // `npm i -g <package.json name>`. Releases ship as @ethnym/cli (and as
  // binaries on GitHub), not under package.json's name. `ethnym update`
  // (commands/update.ts) is ethnym's own.
  update: false,
})

// Progress for people at a terminal: a spinner on stderr with what's happening
// now, from the lib's progress reports. It appears on the first report, so
// instant commands draw nothing, and never for agents or MCP.
cli.use(async (_c, next) => {
  if (!process.stderr.isTTY || isServingMcp()) return next()
  let spinner: Spinner | undefined
  try {
    await withProgress((message) => {
      spinner ??= createSpinner(message)
      spinner.update(message)
    }, next)
  } finally {
    spinner?.stop()
  }
})

// The interactive modes, listed for --help and --llms. src/index.ts opens them
// at a terminal; anywhere else they explain themselves.
for (const [name, description] of [
  ['app', 'Open the full-screen app, laid out like the web wallet (needs a terminal)'],
  ['menu', 'Open the menus: one question at a time, with selectors and submenus (needs a terminal)'],
] as const) {
  cli.command(name, {
    description,
    mcp: false,
    run: () => {
      throw new WalletError('TTY_REQUIRED', `\`ethnym ${name}\` is for people at a terminal`, {
        hint: 'Agents and scripts use the subcommands (`ethnym help` lists them), or --mcp.',
      })
    },
  })
}

// src/index.ts shows these pages before incur parses anything; this listing is
// for --llms, completions and `ethnym --json help`.
cli.command('help', {
  description: 'Every command, grouped by what it is for; or what one command does, with its options: ethnym help send',
  args: z.object({ command: z.array(z.string()).optional().describe('A command, e.g. send or wallet create') }),
  mcp: false,
  run: ({ args }) => {
    const { text, ok } = renderHelp(cli, args.command ?? [])
    if (!ok) throw new WalletError('INVALID_INPUT', text.trim())
    return text
  },
})

cli.command(wallet).command(keystore).command(shamir).command(backup).command(safe).command(delegation)
registerAssetCommands(cli)
registerSendCommands(cli)
registerDecodeCommands(cli)
registerSettingsCommands(cli)
registerUnlockCommands(cli)
registerUpdateCommands(cli)

export default cli
