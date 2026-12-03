import { Cli, z } from 'incur'
import { ANSWER_TEXT, previewConfirmDialog } from '../lib/agent/preview'
import { chainList, chainNames, chains, defaultRpcUrl } from '../lib/chains'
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
  setOfflineMode,
  useRpc,
} from '../lib/settings-store'
import { chainFrom, chainOption } from './shared'

const readOnly = { annotations: { readOnlyHint: true } } as const
const rpcEntry = z.object({ id: z.string(), name: z.string().optional(), url: z.string(), chainId: z.number() })

const settingsOutput = z.object({
  chain: z.enum(chainNames).describe('Default chain'),
  offline: z.boolean().describe('Offline mode: no network requests; sends are signed but not broadcast'),
  ui: z.enum(['app', 'menu']).describe('What \`ethnym\` opens'),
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
    rpcs: chainNames.map((chain) => {
      const active = activeRpcFor(settings, chains[chain].id)
      return { chain, url: active?.url ?? defaultRpcUrl(chain), custom: active !== null }
    }),
  }
}

export function registerSettingsCommands(cli: Cli.Cli<any, any, any>) {
  const settings = Cli.create('settings', { description: 'Default chain, offline mode, and which RPC each chain uses' })

  settings.command('show', { description: 'Show the settings', mcp: readOnly, output: settingsOutput, run: showSettings })

  settings.command('chain', {
    description: 'Set the chain commands and the UI use by default',
    args: z.object({ chain: z.enum(chainNames) }),
    output: settingsOutput,
    run: async ({ args }) => {
      await setDefaultChain(args.chain)
      return showSettings()
    },
  })

  settings.command('ui', {
    description: 'What \`ethnym\` with no arguments opens: the full-screen app (like the web wallet) or the menus',
    args: z.object({ mode: z.enum(['app', 'menu']) }),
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
    args: z.object({ mode: z.enum(['on', 'off']) }),
    output: settingsOutput,
    run: async ({ args }) => {
      await setOfflineMode(args.mode === 'on')
      return showSettings()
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
