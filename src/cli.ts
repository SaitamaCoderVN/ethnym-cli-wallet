import { Cli, z } from 'incur'
import pkg from '../package.json' with { type: 'json' }
import { getBalance } from './lib/balance'
import { keystore, shamir } from './commands/backup-tools'
import { registerUnlockCommands } from './commands/unlock'
import { wallet } from './commands/wallet'
import { chainNames } from './lib/chains'

const cli = Cli.create('ethnym', {
  version: pkg.version,
  description: 'ETHnym wallet for humans and agents. Run with no arguments in a terminal to open the interactive UI.',
  // incur's updater polls the npm registry in the background and runs
  // `npm i -g <package.json name>`. Releases ship as binaries on GitHub instead.
  update: false,
})

cli.command('balance', {
  description: 'Show the native balance of an address or ENS name',
  args: z.object({
    target: z.string().describe('0x address or ENS name, e.g. vitalik.eth'),
  }),
  options: z.object({
    chain: z.enum(chainNames).default('ethereum').describe('Chain to query'),
    rpc: z.url().optional().describe('RPC URL for the chosen chain (default: rpc.zxstim.com)'),
  }),
  alias: { chain: 'c' },
  // MCP serves commands through call_read_tool or call_write_tool. Commands are
  // writes unless marked read-only, so signing commands will need approval by default.
  mcp: { annotations: { title: 'Get balance', readOnlyHint: true } },
  output: z.object({
    address: z.string().describe('Checksummed address'),
    ensName: z.string().nullable().describe('ENS name the address was resolved from'),
    chain: z.enum(chainNames),
    chainId: z.number(),
    symbol: z.string().describe('Native currency symbol'),
    balance: z.string().describe('Balance in the native unit, as a decimal string'),
    wei: z.string().describe('Balance in wei, as an integer string'),
  }),
  examples: [
    { args: { target: 'vitalik.eth' }, description: 'Balance on Ethereum mainnet' },
    {
      args: { target: '0xd8dA6BF26964aF9D7eEd9e03E53415D37aA96045' },
      options: { chain: 'base' },
      description: 'Balance on Base',
    },
  ],
  run: ({ args, options }) => getBalance({ target: args.target, chain: options.chain, rpcUrl: options.rpc }),
})

cli.command(wallet).command(keystore).command(shamir)
registerUnlockCommands(cli)

export default cli
