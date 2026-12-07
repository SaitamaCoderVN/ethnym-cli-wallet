// What `ethnym settings show` prints. The settings commands and the rpc
// commands (rpc.ts, mounted by settings.ts) both answer with it.
import { z } from 'incur'
import { chainNames, chains, defaultRpcUrl } from '../lib/chains'
import { gasStationAddress, loadGasStation } from '../lib/gas-station'
import { rpcAccount } from '../lib/rpc-account'
import { activeRpcFor, defaultChain, loadSettings, trustedAttesters } from '../lib/settings-store'
import { walletLabel } from '@/lib/wallet-meta'
import { columns, reviewersText } from '../lib/explain'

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
  reviewers: z
    .array(z.object({ address: z.string().describe('The address that signs its reviews (ERC-8176 attestations)'), name: z.string() }))
    .describe("Whose reviews make a clear-signing description \"reviewed\" (`ethnym settings reviewers`)"),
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
    reviewers: await trustedAttesters(),
  }
}

export async function gasStationSummary() {
  const address = await gasStationAddress()
  if (!address) return null
  const wallet = await loadGasStation()
  return { address, label: wallet ? walletLabel(wallet) : null }
}

type Settings = Awaited<ReturnType<typeof showSettings>>

/** The gas station in a sentence. */
export function gasStationText(gasStation: Settings['gasStation']): string {
  if (!gasStation) return 'There is no gas station: every wallet pays its own network fees.'
  const who = gasStation.label ? `${gasStation.label} (${gasStation.address})` : `${gasStation.address}, a wallet no longer saved here,`
  return `The gas station is ${who}: with --gas-station, it sends what wallets delegated to Calibur or Ambire sign, and pays the fee. It needs ETH on each chain you use it on.`
}

/** Every setting, as a person reads them. */
export function settingsText(s: Settings): string {
  const rpcs = s.rpcs.map((r) => [chains[r.chain].name, r.url, r.custom ? '(your own)' : r.paid ? '(zxstim-rpc, paid with your credits)' : '(zxstim-rpc, free tier)'])
  return [
    `Default chain: ${chains[s.chain].name}, used when a command gets no --chain.`,
    `Offline mode: ${s.offline ? 'on. ethnym makes no network requests, and sends are signed for `ethnym broadcast` elsewhere.' : 'off.'}`,
    `\`ethnym\` with no arguments opens ${s.ui === 'app' ? 'the full-screen app' : 'the menus'}.`,
    `Logs: ${s.logs ? 'on (`ethnym logs`).' : 'off.'} Update check: ${s.updateCheck ? 'once a day.' : 'off.'}`,
    gasStationText(s.gasStation),
    reviewersText(s.reviewers),
    'The RPC each chain uses:',
    columns(rpcs),
  ].join('\n')
}

