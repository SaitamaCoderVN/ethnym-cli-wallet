// What `ethnym settings show` prints. The settings commands and the rpc
// commands (rpc.ts, mounted by settings.ts) both answer with it.
import { z } from 'incur'
import { chainNames, chains, defaultRpcUrl } from '../lib/chains'
import { gasStationAddress, loadGasStation } from '../lib/gas-station'
import { rpcAccount } from '../lib/rpc-account'
import { activeRpcFor, defaultChain, loadSettings } from '../lib/settings-store'
import { walletLabel } from '@/lib/wallet-meta'

export const settingsOutput = z.object({
  chain: z.enum(chainNames).describe('Default chain'),
  offline: z.boolean().describe('Offline mode: no network requests; sends are signed but not broadcast'),
  ui: z.enum(['app', 'menu']).describe('What `ethnym` opens'),
  logs: z.boolean().describe('Whether logs are kept (`ethnym logs`)'),
  updateCheck: z.boolean().describe('Whether ethnym asks GitHub once a day for a newer release'),
  gasStation: z
    .object({ address: z.string(), label: z.string().nullable().describe("null when that wallet isn't saved here any more") })
    .nullable()
    .describe('The wallet that pays the gas for delegated wallets (`--gas-station`), or null'),
  rpcs: z
    .array(
      z.object({
        chain: z.enum(chainNames),
        url: z.string().describe("The RPC's URL (a paid one without its key)"),
        custom: z.boolean(),
        paid: z.boolean().describe('Spends the signed-in zxstim-rpc account\'s credits (`ethnym rpc login`)'),
      }),
    )
    .describe('The RPC each chain uses'),
})

export async function showSettings() {
  const settings = await loadSettings()
  const signedIn = rpcAccount() !== undefined
  return {
    chain: await defaultChain(),
    offline: settings.offlineMode,
    ui: settings.ui ?? 'app',
    logs: settings.logs === true,
    updateCheck: settings.updateCheck !== false,
    gasStation: await gasStationSummary(),
    rpcs: chainNames.map((chain) => {
      const active = activeRpcFor(settings, chains[chain].id)
      return { chain, url: active?.url ?? defaultRpcUrl(chain), custom: active !== null, paid: active === null && signedIn }
    }),
  }
}

export async function gasStationSummary() {
  const address = await gasStationAddress()
  if (!address) return null
  const wallet = await loadGasStation()
  return { address, label: wallet ? walletLabel(wallet) : null }
}
