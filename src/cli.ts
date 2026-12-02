import { Cli } from 'incur'
import pkg from '../package.json' with { type: 'json' }
import { registerAssetCommands } from './commands/assets'
import { backup } from './commands/backup'
import { keystore, shamir } from './commands/backup-tools'
import { registerSendCommands } from './commands/send'
import { registerSettingsCommands } from './commands/settings'
import { registerUnlockCommands } from './commands/unlock'
import { wallet } from './commands/wallet'

const cli = Cli.create('ethnym', {
  version: pkg.version,
  description: 'ETHnym wallet for humans and agents. Run with no arguments in a terminal to open the interactive UI.',
  // incur's updater polls the npm registry in the background and runs
  // `npm i -g <package.json name>`. Releases ship as binaries on GitHub instead.
  update: false,
})

cli.command(wallet).command(keystore).command(shamir).command(backup)
registerAssetCommands(cli)
registerSendCommands(cli)
registerSettingsCommands(cli)
registerUnlockCommands(cli)

export default cli
