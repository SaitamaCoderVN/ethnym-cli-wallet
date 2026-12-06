import { forgetSessionSecrets } from '@/lib/session-secrets'
import { walletLabel } from '@/lib/wallet-meta'
import type { Wallet } from '@/types/wallet'
import type { ChainName } from '../lib/chains'
import { disablePrompts } from '../lib/prompt'
import { defaultChain, loadSettings } from '../lib/settings-store'
import { loadState, loadWallets, selectedWallet } from '../lib/wallets'
import { errorText } from '../tui/util'
import { delegationMenu } from './delegation'
import { activityMenu, balancesMenu, contactsMenu, receive, sendMenu } from './funds'
import { Back, choose, p, Shown } from './kit'
import { safeMenu } from './safe'
import { backupMenu, settingsMenu } from './settings'
import { walletsMenu } from './wallets'
import { availableUpdate, updateNotice } from '../lib/update'
import { logoLine } from '../tui/logo'

/** What every menu sees: the wallets, the selection, and a session wallet held in memory. */
export type MenuState = {
  wallets: Wallet[]
  stored: Wallet | undefined
  /** A hidden or Shamir wallet open for this session. Never saved. */
  session: Wallet | null
  /** The session wallet if one is open, else the selected one. */
  active: Wallet | undefined
  chain: ChainName
  offline: boolean
  openSession: (wallet: Wallet | null) => void
}

let session: Wallet | null = null

function openSession(wallet: Wallet | null) {
  if (session && session.id !== wallet?.id) forgetSessionSecrets(session.id)
  session = wallet
}

async function load(): Promise<MenuState> {
  const [wallets, state, settings, chain] = await Promise.all([loadWallets(), loadState(), loadSettings(), defaultChain()])
  const stored = selectedWallet(wallets, state)
  return { wallets, stored, session, active: session ?? stored, chain, offline: settings.offlineMode, openSession }
}

type Action = 'balances' | 'send' | 'receive' | 'wallets' | 'safe' | 'delegation' | 'contacts' | 'activity' | 'backup' | 'settings' | 'app' | 'quit'

/**
 * Menu mode: one question at a time, with selectors and submenus. Esc goes back
 * a level; at the top it quits. Returns 'app' to open the full-screen app.
 */
export async function runMenu(): Promise<'quit' | 'app'> {
  // The prompts own the terminal: lib code must not read it directly.
  disablePrompts()
  p.intro(logoLine(!process.env.NO_COLOR))
  const notice = updateNotice()
  if (notice) p.log.info(`${notice.replace('Update with `ethnym update`.', 'Update it under Settings.')}`)
  try {
    for (;;) {
      const state = await load()
      const where = state.active
        ? `${walletLabel(state.active)}${state.session ? ' (this session only)' : ''} on ${state.chain}`
        : `No wallet selected, ${state.chain}`
      let action: Action
      try {
        action = await choose<Action>(`${where}${state.offline ? ', offline' : ''}. What would you like to do?`, [
          { value: 'balances', label: 'Balances', hint: 'ETH, tokens and NFTs' },
          { value: 'send', label: 'Send', hint: 'ETH, a token, an NFT, a message or a raw transaction' },
          { value: 'receive', label: 'Receive', hint: 'address and QR code' },
          { value: 'wallets', label: 'Wallets…', hint: 'switch, create, import, accounts, backup of a wallet' },
          { value: 'safe', label: 'Safe accounts…', hint: 'multisig: create, send, approve' },
          { value: 'delegation', label: 'Delegation…', hint: 'EIP-7702: Simple7702Account, Calibur or Ambire' },
          { value: 'contacts', label: 'Address book…' },
          { value: 'activity', label: 'Activity' },
          { value: 'backup', label: 'Backup…', hint: 'device backup, keystore tool' },
          { value: 'settings', label: 'Settings…', hint: availableUpdate() ? `chain, RPCs, offline mode, unlocking; ethnym ${availableUpdate()} is out` : 'chain, RPCs, offline mode, unlocking for agents' },
          { value: 'app', label: 'Open the full-screen app' },
          { value: 'quit', label: 'Quit' },
        ])
      } catch (error) {
        if (error instanceof Back) break
        throw error
      }
      if (action === 'quit') break
      if (action === 'app') return 'app'
      try {
        await actions[action](state)
      } catch (error) {
        // Esc goes back to this menu; errors already on a spinner aren't repeated.
        if (error instanceof Back || error instanceof Shown) continue
        p.log.error(errorText(error))
      }
    }
  } finally {
    openSession(null)
  }
  p.outro('Bye. In a shell, ethnym help lists every command.')
  return 'quit'
}

const actions: Record<Exclude<Action, 'app' | 'quit'>, (state: MenuState) => Promise<void>> = {
  balances: balancesMenu,
  send: sendMenu,
  receive,
  wallets: walletsMenu,
  safe: safeMenu,
  delegation: delegationMenu,
  contacts: contactsMenu,
  activity: activityMenu,
  backup: backupMenu,
  settings: settingsMenu,
}
