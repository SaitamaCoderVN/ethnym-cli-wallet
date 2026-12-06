import { Cli, z } from 'incur'
import { isAddress } from 'viem'
import { WalletError } from '../lib/errors'
import { LOG_ACTIONS, clearLogs, loadLogs } from '../lib/logs'
import { ANSWER_TEXT, previewConfirmDialog } from '../lib/agent/preview'
import { chainList, chainNames, chains, defaultRpcUrl } from '../lib/chains'
import { explorerUrl } from '../lib/send'
import {
  activeRpcFor,
  addRpc,
  CONFIRM_STYLES,
  confirmPrefs,
  setConfirmPrefs,
  defaultChain,
  loadSettings,
  removeRpc,
  resetRpc,
  setDefaultChain,
  setInteractiveMode,
  setLogs,
  setUpdateCheck,
  setOfflineMode,
  useRpc,
} from '../lib/settings-store'
import { gasStationAddress, loadGasStation, setGasStation } from '../lib/gas-station'
import { walletLabel } from '@/lib/wallet-meta'
import { resolveWallet } from '../lib/wallets'
import { chainFrom, chainOption } from './shared'

const readOnly = { annotations: { readOnlyHint: true } } as const
const rpcEntry = z.object({ id: z.string(), name: z.string().optional(), url: z.string(), chainId: z.number() })

const settingsOutput = z.object({
  chain: z.enum(chainNames).describe('Default chain'),
  offline: z.boolean().describe('Offline mode: no network requests; sends are signed but not broadcast'),
  ui: z.enum(['app', 'menu']).describe('What \`ethnym\` opens'),
  logs: z.boolean().describe('Whether logs are kept (`ethnym logs`)'),
  updateCheck: z.boolean().describe('Whether ethnym asks GitHub once a day for a newer release'),
  gasStation: z
    .object({ address: z.string(), label: z.string().nullable().describe("null when that wallet isn't saved here any more") })
    .nullable()
    .describe('The wallet that pays the gas for delegated wallets (`--gas-station`), or null'),
  rpcs: z
    .array(z.object({ chain: z.enum(chainNames), url: z.string(), custom: z.boolean() }))
    .describe('The RPC each chain uses'),
})

async function showSettings() {
  const settings = await loadSettings()
  return {
    chain: await defaultChain(),
    offline: settings.offlineMode,
    ui: settings.ui ?? 'app',
    logs: settings.logs === true,
    updateCheck: settings.updateCheck !== false,
    gasStation: await gasStationSummary(),
    rpcs: chainNames.map((chain) => {
      const active = activeRpcFor(settings, chains[chain].id)
      return { chain, url: active?.url ?? defaultRpcUrl(chain), custom: active !== null }
    }),
  }
}

async function gasStationSummary() {
  const address = await gasStationAddress()
  if (!address) return null
  const wallet = await loadGasStation()
  return { address, label: wallet ? walletLabel(wallet) : null }
}

export function registerSettingsCommands(cli: Cli.Cli<any, any, any>) {
  const settings = Cli.create('settings', { description: 'Default chain, offline mode, logs, the gas station, and which RPC each chain uses' })

  settings.command('show', { description: 'Show the settings', mcp: readOnly, output: settingsOutput, run: showSettings })

  settings.command('chain', {
    description: 'Set the chain commands and the UI use by default',
    args: z.object({ chain: z.enum(chainNames).describe('The chain commands and the app use when none is given') }),
    output: settingsOutput,
    run: async ({ args }) => {
      await setDefaultChain(args.chain)
      return showSettings()
    },
  })

  settings.command('gas-station', {
    description:
      'The wallet that pays the network fees of your delegated wallets, with --gas-station on send, message and delegation. A wallet delegated to Calibur or Ambire (`ethnym delegation set`) signs, and the gas station sends it and pays. Without a wallet, shows the current one; --off turns it off',
    args: z.object({ wallet: z.string().optional().describe('Wallet: label, address or id') }),
    options: z.object({ off: z.boolean().optional().describe('Turn the gas station off: every wallet pays its own fees') }),
    output: z.object({ gasStation: settingsOutput.shape.gasStation }),
    examples: [{ args: { wallet: 'Gas' }, description: 'Make the wallet named Gas the gas station' }],
    run: async ({ args, options }) => {
      if (options.off && args.wallet) throw new WalletError('INVALID_INPUT', 'Pass a wallet or --off, not both')
      if (options.off) await setGasStation(null)
      else if (args.wallet) await setGasStation((await resolveWallet(args.wallet)).wallet)
      return { gasStation: await gasStationSummary() }
    },
  })

  settings.command('ui', {
    description: 'What \`ethnym\` with no arguments opens: the full-screen app (like the web wallet) or the menus',
    args: z.object({ mode: z.enum(['app', 'menu']).describe('app: the full-screen app; menu: one question at a time') }),
    output: z.object({ ui: z.enum(['app', 'menu']) }),
    run: async ({ args }) => {
      await setInteractiveMode(args.mode)
      return { ui: args.mode }
    },
  })

  settings.command('confirm', {
    description:
      'How the ethnym agent asks before signing (unlock --confirm): which button enter presses, and the style, including Touch ID on macOS. --preview shows it without signing anything',
    options: z.object({
      default: z.enum(['deny', 'sign']).optional().describe('The button enter presses. deny (the default) means a stray keypress never approves a payment'),
      style: z
        .enum(CONFIRM_STYLES)
        .optional()
        .describe("macOS: dialog (compact), alert (bigger, red critical badge), or touchid (a finger, an Apple Watch or the Mac's password approves)"),
      preview: z.boolean().optional().describe('Show the dialog now with a made-up transaction'),
    }),
    output: z.object({ default: z.enum(['deny', 'sign']), style: z.enum(CONFIRM_STYLES), preview: z.string().nullable() }),
    run: async ({ options }) => {
      const prefs =
        options.default || options.style
          ? await setConfirmPrefs({ ...(options.default && { defaultButton: options.default }), ...(options.style && { style: options.style }) })
          : await confirmPrefs()
      const preview = options.preview ? ANSWER_TEXT[await previewConfirmDialog()] : null
      return { default: prefs.defaultButton, style: prefs.style, preview }
    },
  })

  settings.command('offline', {
    description:
      'Turn offline mode on or off. When on, ethnym makes no network requests: sends are signed and printed for `ethnym broadcast` on an online machine',
    args: z.object({ mode: z.enum(['on', 'off']).describe('on: no network requests; off: back online') }),
    output: settingsOutput,
    run: async ({ args }) => {
      await setOfflineMode(args.mode === 'on')
      return showSettings()
    },
  })

  settings.command('update-check', {
    description:
      'Turn the daily update check on or off. When on, ethnym asks GitHub at most once a day, in the background, whether a newer release is out, and says so at a terminal. Never in offline mode; ETHNYM_NO_UPDATE_CHECK=1 also turns it off',
    args: z.object({ mode: z.enum(['on', 'off']).describe('on: check once a day; off: never') }),
    output: settingsOutput,
    run: async ({ args }) => {
      await setUpdateCheck(args.mode === 'on')
      return showSettings()
    },
  })

  settings.command('logs', {
    description:
      'Turn logs on or off, or clear them. When on, ethnym logs what is done with it on this device (wallets, sends, Safe approvals, backups, settings, unlocking), for `ethnym logs`. Off by default. They hold no secrets and never mentions hidden or Shamir wallets',
    args: z.object({ mode: z.enum(['on', 'off', 'clear']).describe('on, off, or clear: delete every entry') }),
    output: settingsOutput.extend({ cleared: z.number().nullable().describe('Entries deleted, for clear') }),
    run: async ({ args }) => {
      const cleared = args.mode === 'clear' ? await clearLogs() : null
      if (args.mode !== 'clear') await setLogs(args.mode === 'on')
      return { ...(await showSettings()), cleared }
    },
  })

  cli.command('logs', {
    description:
      'Logs: what was done with ethnym on this device, newest first (wallets created, imported, deleted or revealed; sends; Safe approvals; backups; settings; unlocking). Off by default: `ethnym settings logs on`. Sent transactions alone are in `ethnym transactions`',
    options: z.object({
      wallet: z.string().optional().describe('Only entries involving this wallet (label or address)'),
      limit: z.coerce.number().int().positive().default(50).describe('At most this many entries'),
    }),
    mcp: readOnly,
    output: z.object({
      on: z.boolean().describe('Whether new actions are being logged'),
      entries: z.array(
        z.object({
          time: z.string().describe('ISO time'),
          action: z.enum(LOG_ACTIONS),
          text: z.string(),
          via: z.enum(['cli', 'mcp', 'app', 'menu', 'agent']),
          wallets: z.array(z.string()).describe("This device's wallets it involved"),
          chain: z.string().nullable(),
          txHash: z.string().nullable(),
          explorerUrl: z.string().nullable(),
        }),
      ),
    }),
    run: async ({ options }) => {
      const wallet = options.wallet ? (isAddress(options.wallet, { strict: false }) ? options.wallet : (await resolveWallet(options.wallet)).wallet.address) : undefined
      const entries = await loadLogs({ wallet, limit: options.limit })
      return {
        on: (await loadSettings()).logs === true,
        entries: entries.map((e) => {
          const chainId = e.chain && e.chain in chains ? chains[e.chain as keyof typeof chains].id : undefined
          return {
            time: e.time,
            action: e.action,
            text: e.text,
            via: e.via,
            wallets: e.wallets ?? [],
            chain: e.chain ?? null,
            txHash: e.txHash ?? null,
            explorerUrl: chainId !== undefined && e.txHash ? explorerUrl(chainId, e.txHash as `0x${string}`) : null,
          }
        }),
      }
    },
  })

  const rpc = Cli.create('rpc', { description: 'Custom RPC endpoints, per chain. Without one, a chain uses rpc.zxstim.com' })

  rpc.command('list', {
    description: 'List saved RPCs, and which is active on each chain',
    mcp: readOnly,
    output: z.object({ rpcs: z.array(rpcEntry.extend({ chain: z.string(), active: z.boolean() })) }),
    run: async () => {
      const s = await loadSettings()
      return {
        rpcs: s.rpcList.map((r) => ({
          ...r,
          chain: chainList.find((c) => c.id === r.chainId)?.name ?? `chain ${r.chainId}`,
          active: activeRpcFor(s, r.chainId)?.id === r.id,
        })),
      }
    },
  })

  rpc.command('add', {
    description: "Save an RPC for a chain, after checking it serves that chain. Use `ethnym rpc use` to switch to it",
    args: z.object({ url: z.string().describe('http(s) URL') }),
    options: z.object({ chain: chainOption, name: z.string().optional().describe('A label, e.g. "Alchemy"'), use: z.boolean().optional().describe('Make it active right away') }),
    output: rpcEntry,
    run: async ({ args, options }) => {
      const entry = await addRpc({ url: args.url, name: options.name, chain: await chainFrom(options.chain) })
      if (options.use) await useRpc(entry.id)
      return entry
    },
  })

  rpc.command('use', {
    description: 'Make a saved RPC the active one for its chain',
    args: z.object({ rpc: z.string().describe('Id, URL or name') }),
    output: rpcEntry,
    run: ({ args }) => useRpc(args.rpc),
  })

  rpc.command('remove', {
    description: 'Delete a saved RPC. Its chain goes back to rpc.zxstim.com if it was active',
    args: z.object({ rpc: z.string().describe('Id, URL or name') }),
    output: rpcEntry,
    run: ({ args }) => removeRpc(args.rpc),
  })

  rpc.command('reset', {
    description: 'Use rpc.zxstim.com again for a chain',
    options: z.object({ chain: chainOption }),
    output: settingsOutput,
    run: async ({ options }) => {
      await resetRpc(await chainFrom(options.chain))
      return showSettings()
    },
  })

  cli.command(settings).command(rpc)
}
