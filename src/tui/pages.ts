/**
 * The UI's pages and the panels on each, in the same order as the web wallet's
 * navbar and cards. Number keys pick a page, Tab moves between its panels.
 */

export type PanelId =
  | 'wallets'
  | 'send'
  | 'balances'
  | 'address-book'
  | 'outgoing'
  | 'incoming'
  | 'logs'
  | 'keystore'
  | 'device-backup'
  | 'cloud-sync'
  | 'network'
  | 'rpc'
  | 'unlock'
  | 'update'
  | 'safes'
  | 'safe-send'
  | 'safe-pending'
  | 'delegation'
  | 'gas-station'
  | 'reviewers'

export type PanelDef = {
  id: PanelId
  title: string
  /** What a placeholder panel will be for. */
  about?: string
}

export type PageDef = { label: string; panels: [PanelDef, ...PanelDef[]] }

export const pages: [PageDef, ...PageDef[]] = [
  {
    label: 'Home',
    panels: [
      { id: 'wallets', title: 'Wallets' },
      { id: 'send', title: 'Send' },
      { id: 'balances', title: 'Balances' },
    ],
  },
  { label: 'Address book', panels: [{ id: 'address-book', title: 'Address book' }] },
  {
    label: 'Activity',
    panels: [
      { id: 'outgoing', title: 'Outgoing' },
      { id: 'incoming', title: 'Incoming', about: 'Transfers received by this wallet. Coming soon, as in the web wallet.' },
      { id: 'logs', title: 'Logs' },
    ],
  },
  {
    label: 'Backup',
    panels: [
      { id: 'keystore', title: 'Keystore' },
      { id: 'device-backup', title: 'Local device backup' },
      { id: 'cloud-sync', title: 'Cloud sync', about: 'Sync wallets across devices. Coming soon, as in the web wallet.' },
    ],
  },
  {
    label: 'Settings',
    panels: [
      { id: 'network', title: 'Network' },
      { id: 'rpc', title: 'RPC' },
      { id: 'unlock', title: 'Unlocking for agents' },
      { id: 'update', title: 'Update' },
      { id: 'gas-station', title: 'Gas station' },
      { id: 'reviewers', title: 'Clear signing' },
    ],
  },
  // Not in the web wallet yet: last, so the pages before keep their numbers.
  {
    label: 'Safe',
    panels: [
      { id: 'safes', title: 'Safe accounts' },
      { id: 'safe-send', title: 'Send from a Safe' },
      { id: 'safe-pending', title: 'Pending' },
    ],
  },
  { label: 'Delegation', panels: [{ id: 'delegation', title: 'Delegation (EIP-7702)' }] },
]

export const PANEL_IDS = pages.flatMap((p) => p.panels.map((panel) => panel.id))

/** Border, padding and a full 42-character address. Addresses are never truncated. */
export const PANEL_MIN_WIDTH = 46
export const PANEL_GAP = 1
/** The app's own horizontal padding, both sides. */
export const APP_PADDING = 2

/** Side-by-side panels only when each one fits a full address. Otherwise one at a time. */
export function fitsSideBySide(columns: number, panelCount: number): boolean {
  return columns >= panelCount * PANEL_MIN_WIDTH + (panelCount - 1) * PANEL_GAP + APP_PADDING
}
