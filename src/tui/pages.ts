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
  | 'keystore'
  | 'device-backup'
  | 'cloud-sync'
  | 'network'
  | 'rpc'

export type PanelDef = {
  id: PanelId
  title: string
  /** What the panel is for. Shown while it's a placeholder. */
  about?: string
  /** The panel opens on a text field, so entering it starts typing. */
  field?: boolean
  /** Panel-specific keys for the hint line, when not typing. */
  hint?: string
  /** Panel-specific keys for the hint line, while typing. */
  typingHint?: string
}

export type PageDef = { label: string; panels: [PanelDef, ...PanelDef[]] }

export const pages: [PageDef, ...PageDef[]] = [
  {
    label: 'Home',
    panels: [
      { id: 'wallets', title: 'Wallets', about: 'Create, import and switch between wallets.' },
      { id: 'send', title: 'Send', about: 'Send ETH, tokens, NFTs or a raw transaction.' },
      { id: 'balances', title: 'Balances', field: true, hint: 'enter type', typingHint: 'enter look up' },
    ],
  },
  {
    label: 'Address book',
    panels: [{ id: 'address-book', title: 'Address book', about: 'Saved addresses to send to.' }],
  },
  {
    label: 'Activity',
    panels: [
      { id: 'outgoing', title: 'Outgoing', about: 'Transactions sent from this wallet.' },
      { id: 'incoming', title: 'Incoming', about: 'Transfers received by this wallet.' },
    ],
  },
  {
    label: 'Backup',
    panels: [
      { id: 'keystore', title: 'Keystore', about: 'Convert a secret phrase or private key to a keystore file.' },
      { id: 'device-backup', title: 'Local device backup', about: 'Back up all wallets on this device.' },
      { id: 'cloud-sync', title: 'Cloud sync', about: 'Sync wallets across devices.' },
    ],
  },
  {
    label: 'Settings',
    panels: [
      { id: 'network', title: 'Network', hint: '↑↓ move · enter select' },
      { id: 'rpc', title: 'RPC' },
    ],
  },
]

/** Border, padding and a full 42-character address. Addresses are never truncated. */
export const PANEL_MIN_WIDTH = 46
export const PANEL_GAP = 1
/** The app's own horizontal padding, both sides. */
export const APP_PADDING = 2

/** Side-by-side panels only when each one fits a full address. Otherwise one at a time. */
export function fitsSideBySide(columns: number, panelCount: number): boolean {
  return columns >= panelCount * PANEL_MIN_WIDTH + (panelCount - 1) * PANEL_GAP + APP_PADDING
}
