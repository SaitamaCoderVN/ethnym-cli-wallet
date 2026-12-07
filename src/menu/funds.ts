import { formatUnits, type Hex, parseGwei } from 'viem'
import { isPasskeyWallet, walletLabel } from '@/lib/wallet-meta'
import { sentTransactions } from '../lib/transactions'
import { logLine, clearLogs, loadLogs } from '../lib/logs'
import { addCustomNft, addCustomToken, findToken, getNftHoldings, getTokenBalances } from '../lib/assets'
import { getBalance } from '../lib/balance'
import { chainList, chains } from '../lib/chains'
import { addContact, loadContacts, removeContact, searchContacts } from '../lib/contacts'
import { WalletError } from '../lib/errors'
import { type Pending, pendingTransactions } from '../lib/pending'
import { prepareCancel, prepareSpeedUp } from '../lib/replace'
import {
  type Asset,
  type Broadcast,
  executeSend,
  explorerUrl,
  type OfflineFees,
  type PreparedSend,
  parseRawTransaction,
  prepareRawSend,
  prepareMessage,
  prepareSend,
  type SendResult,
  type Speed,
} from '../lib/send'
import { loadSettings, setLogs } from '../lib/settings-store'
import { loadGasStation } from '../lib/gas-station'
import type { MenuState } from '.'
import { ask, choose, p, run, Shown, showOutcome, showQr, signWithPasswords, yes } from './kit'
import { count, sentText } from '../lib/explain'
import type { ChainName } from '../lib/chains'
import { PUBLIC_MESSAGE, quoted } from '../lib/message'

function needWallet(state: MenuState) {
  if (!state.active) throw new WalletError('NO_WALLET_SELECTED', 'Select or create a wallet first, in Wallets')
  return state.active
}

export async function receive(state: MenuState) {
  const wallet = needWallet(state)
  showQr(wallet.address)
  // Always the full address: truncated addresses invite address poisoning.
  p.note(wallet.address, `Receive to ${walletLabel(wallet)}`)
}

export async function balancesMenu(state: MenuState) {
  const own = state.active
  const target = own
    ? await choose('Balances of', [
        { value: own.address, label: walletLabel(own), hint: own.address },
        { value: '', label: 'Another address, ENS name or wallet…' },
      ])
    : ''
  const who = target || (await ask('Address, ENS name or wallet', { placeholder: 'vitalik.eth' }))
  const data = await run(
    `Getting balances on ${state.chain}…`,
    async () => {
      const native = await getBalance({ target: who, chain: state.chain })
      const tokens = await getTokenBalances({ owner: native.address, chain: state.chain }).catch(() => [])
      const nfts = await getNftHoldings({ owner: native.address, chain: state.chain }).catch(() => [])
      return { native, tokens, nfts }
    },
    (d) => `${d.native.balance} ${d.native.symbol} on ${state.chain}`,
  )
  p.note(
    [
      data.native.address,
      `${data.native.balance} ${data.native.symbol}`,
      '',
      'Tokens',
      ...(data.tokens.length ? data.tokens.map((t) => `  ${t.balance ?? 'error'} ${t.symbol}  ${t.name}${t.verified ? '' : ' (added)'}`) : ['  none on the list']),
      '',
      'NFTs',
      ...(data.nfts.length
        ? data.nfts.map((n) => `  ${n.name}: ${n.tokenIds.length ? n.tokenIds.map((id) => `#${id}`).join(' ') : `${n.count ?? '--'} owned`}`)
        : ['  none found']),
    ].join('\n'),
    data.native.ensName ?? (own && data.native.address === own.address ? walletLabel(own) : 'Balances'),
  )
  const next = await choose('Anything else?', [
    { value: 'done', label: 'Back to the menu' },
    { value: 'token', label: 'Add a token…', hint: 'by contract address' },
    { value: 'nft', label: 'Add an NFT collection…' },
  ])
  if (next === 'done') return
  const address = await ask('Contract address')
  const added = await run('Reading the contract…', () =>
    next === 'token' ? addCustomToken(state.chain, address) : (addCustomNft(state.chain, address) as Promise<{ name: string; symbol: string }>),
  )
  p.log.success(`Added ${added.name} (${added.symbol}). It shows in Balances from now on.`)
}

/** A recipient: typed, or picked from contacts and saved wallets. */
async function pickRecipient(state: MenuState): Promise<string> {
  const contacts = await loadContacts()
  const picked = await choose('Send to', [
    { value: '', label: 'Type an address or ENS name…' },
    ...contacts.map((c) => ({ value: c.address, label: c.name, hint: c.address })),
    ...state.wallets.filter((w) => w.address !== state.active?.address).map((w) => ({ value: w.address, label: walletLabel(w), hint: w.address })),
  ])
  return picked || ask('Address or ENS name', { placeholder: 'vitalik.eth' })
}

/** In place of a pending transaction: its hash and nonce. */
type Replacing = { hash: Hex; nonce: number }

export async function sendMenu(state: MenuState, replace?: Replacing) {
  const wallet = needWallet(state)
  if (isPasskeyWallet(wallet)) throw new WalletError('PASSKEY_UNSUPPORTED', 'Passkey wallets only sign in the web wallet')
  const symbol = chains[state.chain].nativeCurrency.symbol
  const pending = replace || state.offline ? [] : await pendingTransactions({ wallet: wallet.address, check: false })
  if (replace) p.log.info(`In place of ${replace.hash}: its nonce (${replace.nonce}), with a higher fee, so only one of the two can be mined.`)
  const kind = await choose(replace ? 'What do you want to send instead?' : 'What do you want to send?', [
    { value: 'native', label: symbol },
    { value: 'erc20', label: 'A token' },
    { value: 'erc721', label: 'An NFT' },
    { value: 'message', label: 'A message', hint: `0 ${symbol}, with text anyone can read` },
    // Raw JSON sets its own nonce.
    ...(replace ? [] : [{ value: 'raw', label: 'A raw transaction (JSON)' }]),
    ...(pending.length ? [{ value: 'pending', label: 'Speed up or cancel a pending one…', hint: 'sent, and not seen mined yet' }] : []),
  ])
  if (kind === 'pending') return pendingMenu(state)

  let prepared: PreparedSend
  if (kind === 'raw') {
    const json = await ask('Transaction JSON', { placeholder: '{"to":"0x…","chainId":1,"value":"0x…"}' })
    prepared = await run('Checking the transaction…', () => prepareRawSend(wallet, parseRawTransaction(json)), () => 'Ready to review')
  } else {
    let asset: Asset = { kind: 'native' }
    if (kind === 'erc20') {
      const held = state.offline ? [] : await run('Finding your tokens…', () => getTokenBalances({ owner: wallet.address as `0x${string}`, chain: state.chain }), (t) => `${t.length} tokens`)
      const pick = await choose('Which token?', [
        ...held.filter((t) => t.raw !== '0').map((t) => ({ value: t.address as string, label: t.symbol, hint: `${t.balance} available` })),
        { value: '', label: 'Another token…', hint: 'symbol or contract address' },
      ])
      const token = await findToken(state.chain, pick || (await ask('Token symbol or contract address')))
      asset = { kind: 'erc20', token }
    } else if (kind === 'erc721') {
      const owned = state.offline ? [] : await run('Finding your NFTs…', () => getNftHoldings({ owner: wallet.address as `0x${string}`, chain: state.chain }), (n) => `${n.length} collections`)
      const pick = await choose('Which NFT?', [
        ...owned.flatMap((c) => c.tokenIds.map((id) => ({ value: `${c.address}:${id}`, label: `${c.name} #${id}` }))),
        { value: '', label: 'Another one…', hint: 'collection address and token id' },
      ])
      const [contract, id] = pick ? pick.split(':') : [await ask('Collection contract address'), await ask('Token id', { validate: (v) => (/^\d+$/.test(v.trim()) ? undefined : 'A whole number') })]
      asset = { kind: 'erc721', contract: contract as `0x${string}`, tokenId: BigInt(id!) }
    }
    const onlyMessage = kind === 'message'
    const to = await pickRecipient(state)
    const amount =
      asset.kind === 'erc721' || onlyMessage
        ? undefined
        : await ask(`Amount${asset.kind === 'erc20' ? ` of ${asset.token.symbol}` : ` of ${symbol}`}`, {
            placeholder: 'max for everything',
            validate: (v) => (/^(max|\d+(\.\d+)?)$/i.test(v.trim()) ? undefined : 'A number like 0.5, or max'),
          })
    const message = onlyMessage
      ? await ask('Message (anyone can read it, on-chain, for good)')
      : asset.kind === 'native'
        ? await ask('Message (optional; anyone can read it, on-chain, for good)', { optional: true, placeholder: 'enter to skip' })
        : undefined
    const speed = await choose<Speed>('Speed', [
      { value: 'normal', label: 'Normal' },
      { value: 'fast', label: 'Fast', hint: '1.1× the fee' },
      { value: 'slow', label: 'Slow', hint: '0.9× the fee' },
    ])
    const offline: OfflineFees | undefined = state.offline
      ? {
          nonce: Number(await ask('Nonce (offline)')),
          gas: BigInt(await ask('Gas limit (offline)', { initial: '21000' })),
          maxFeePerGas: parseGwei(await ask('Max fee, gwei (offline)')),
          maxPriorityFeePerGas: parseGwei(await ask('Priority fee, gwei (offline)')),
        }
      : undefined
    const station = state.offline ? null : await loadGasStation()
    const gasStation =
      station !== null &&
      station.address.toLowerCase() !== wallet.address.toLowerCase() &&
      (await choose('Who pays the network fee?', [
        { value: false, label: walletLabel(wallet) },
        { value: true, label: `The gas station, ${walletLabel(station)}`, hint: 'the wallet must delegate to Calibur or Ambire (Delegation…)' },
      ]))
    const common = { wallet, chain: state.chain, to, speed, offline, gasStation, replace: replace?.hash }
    prepared = await run(
      `Checking the send to ${to}…`,
      () => (onlyMessage ? prepareMessage({ ...common, message: message ?? '' }) : prepareSend({ ...common, asset, amount, message })),
      () => 'Ready to review',
    )
  }

  await reviewAndSend(state, prepared)
}

/**
 * Shows the review, then signs and sends it, and waits for it to be mined.
 * One that isn't mined in 3 minutes can be sped up, cancelled or replaced.
 */
async function reviewAndSend(state: MenuState, prepared: PreparedSend): Promise<void> {
  const { wallet } = prepared
  const known = prepared.recipient.ensName ?? prepared.recipient.walletLabel
  p.note(
    [
      `From: ${walletLabel(wallet)}`,
      `      ${wallet.address}`,
      ...prepared.description,
      ...(known ? [`(${known} is ${prepared.recipient.address})`] : []),
      ...(prepared.message ? [PUBLIC_MESSAGE] : []),
    ].join('\n'),
    'Review',
  )
  if (!(await yes(prepared.network ? 'Sign and send it?' : 'Sign it (offline, not sent)?', false))) return
  let sent: Broadcast | undefined
  let result: SendResult
  try {
    result = await signWithPasswords(wallet, prepared.sponsorship?.gasStation ?? null, (password, gasStationPassword) =>
      run(
        'Signing…',
        () => executeSend(prepared, { password }, { gasStationPassword, onBroadcast: (b) => (sent = b) }),
        (r) => (!r.broadcast ? 'Signed, not sent' : r.replacedBy ? `Mined instead: ${r.replacedBy}` : r.status === 'success' ? 'Confirmed' : 'Sent'),
      ),
    )
  } catch (error) {
    // Not mined in 3 minutes: it's still pending.
    if (sent && error instanceof Shown && (error.original as { code?: string })?.code === 'TX_TIMEOUT') return replaceMenu(state, sent.hash, sent.chain, sent.nonce)
    throw error
  }
  showOutcome(sentText(prepared, result), result, { replacing: Boolean(prepared.replaces) })
}

/** The wallet's pending transactions: pick one to speed up, cancel or replace. */
export async function pendingMenu(state: MenuState) {
  const wallet = needWallet(state)
  const list = await run(
    'Checking pending transactions…',
    () => pendingTransactions({ wallet: wallet.address, check: !state.offline }),
    (l) => (l.length ? `${l.length} waiting to be mined` : 'Nothing pending'),
  )
  if (!list.length) return p.log.info(`Nothing sent from ${walletLabel(wallet)} is waiting to be mined.`)
  const picked =
    list.length === 1
      ? list[0]!
      : await choose<Pending>(
          'Which one?',
          list.map((pd) => ({ value: pd, label: pd.latest.text, hint: `nonce ${pd.nonce} on ${pd.chain}${pd.checked ? '' : ', not checked'}` })),
        )
  return replaceMenu(state, picked.latest.hash, picked.chain, picked.nonce)
}

/** What to do with a transaction that's waiting to be mined. */
async function replaceMenu(state: MenuState, hash: Hex, chain: ChainName, nonce: number): Promise<void> {
  const symbol = chains[chain].nativeCurrency.symbol
  const action = await choose(`${hash} is waiting to be mined. Do something about it?`, [
    { value: 'speed-up' as const, label: 'Speed it up', hint: 'send it again, with a higher fee' },
    { value: 'cancel' as const, label: 'Cancel it', hint: `0 ${symbol} to yourself in its place, with a higher fee` },
    { value: 'replace' as const, label: 'Send something else in its place…' },
    { value: 'leave' as const, label: 'Leave it', hint: 'it may be mined yet' },
  ])
  if (action === 'leave') return
  if (action === 'replace') return sendMenu({ ...state, chain }, { hash, nonce })
  const input = { hash, chain, wallet: state.active }
  const prepared = await run(
    action === 'speed-up' ? 'Preparing the speed-up…' : 'Preparing the cancel…',
    () => (action === 'speed-up' ? prepareSpeedUp(input) : prepareCancel(input)),
    () => 'Ready to review',
  )
  return reviewAndSend(state, prepared)
}

export async function activityMenu(state: MenuState) {
  const on = (await loadSettings()).logs === true
  const pending = state.active ? await pendingTransactions({ wallet: state.active.address, check: false }) : []
  const action = await choose('Activity', [
    { value: 'sent' as const, label: state.active ? `Sent from ${walletLabel(state.active)}` : 'Sent transactions', hint: 'with ethnym' },
    ...(pending.length ? [{ value: 'pending' as const, label: 'Pending', hint: 'not seen mined yet: speed up, cancel or replace' }] : []),
    { value: 'logs' as const, label: `Logs${on ? '' : ' (off)'}`, hint: 'everything done here, to look back on' },
  ])
  if (action === 'logs') return logsMenu()
  if (action === 'pending') return pendingMenu(state)
  return sentMenu(state)
}

/** The logs: what was done with ethnym here. Off until turned on. */
async function logsMenu() {
  if ((await loadSettings()).logs !== true) {
    p.note(
      [
        'When on, ethnym keeps a log of what you do with it on this device: wallets',
        'created, imported, deleted or revealed, sends, Safe approvals, backups,',
        'settings, unlocking. It stays on this device and holds no secrets.',
        'Hidden and Shamir wallets are never in it.',
      ].join('\n'),
      'Logs are off',
    )
    if (await yes('Turn it on?', false)) {
      await setLogs(true)
      p.log.success('Logs are on: from now on, what you do with ethnym on this device is logged here, under Activity → Logs.')
    }
    return
  }
  const entries = await loadLogs({ limit: 30 })
  if (entries.length) p.note(entries.map((e) => `${logLine(e)}${e.txHash ? `\n  ${e.txHash}` : ''}`).join('\n'), `Logs${entries.length === 30 ? ' (latest 30)' : ''}`)
  else p.log.info('Nothing logged yet.')
  const next = await choose('Logs', [
    { value: 'back' as const, label: 'Back' },
    { value: 'off' as const, label: 'Turn logs off', hint: 'keeps what is logged' },
    { value: 'clear' as const, label: 'Clear the logs', hint: 'deletes every entry' },
  ])
  if (next === 'off') {
    await setLogs(false)
    p.log.success('Logs are off. What was logged is kept until you clear it.')
  }
  if (next === 'clear' && (await yes('Delete every log entry?', false))) {
    const deleted = await clearLogs()
    p.log.success(`Deleted ${count(deleted, 'log entry', 'log entries')}. ${(await loadSettings()).logs ? 'Logging goes on from here.' : 'Logs stay off.'}`)
  }
}

async function sentMenu(state: MenuState) {
  const wallet = needWallet(state)
  // Checking the pending ones first moves those mined since into the history.
  const pending = state.offline ? [] : await run('Checking pending transactions…', () => pendingTransactions({ wallet: wallet.address }), (l) => (l.length ? `${l.length} waiting to be mined` : 'Nothing pending'))
  if (pending.length) {
    p.note(pending.map((pd) => `${pd.latest.text}\n  nonce ${pd.nonce} on ${pd.chain}: ${pd.latest.hash}`).join('\n'), 'Waiting to be mined')
  }
  const records = await sentTransactions(wallet.address)
  if (!records.length) return p.log.info('Nothing sent from this wallet with ethnym yet.')
  p.note(
    records
      .slice(0, 20)
      .map((r) => {
        const chain = chainList.find((c) => c.id === r.chainId)
        const amount =
          r.type === 'erc721'
            ? `Token ID ${r.nftId}`
            : r.type === 'erc20'
              ? `${formatUnits(BigInt(r.tokenValue ?? '0'), r.tokenDecimals ?? 18)} ${r.tokenSymbol ?? ''}`
              : `${formatUnits(BigInt(r.nativeValue ?? '0'), 18)} ${chain?.nativeCurrency.symbol ?? 'ETH'}`
        const message = r.message ? `\n  Message: ${quoted(r.message)}` : ''
        return `${new Date(r.timestamp).toLocaleString()}  ${amount} to ${r.to}${r.ensName ? ` (${r.ensName})` : ''}${message}\n  ${explorerUrl(r.chainId, r.txHash) ?? r.txHash}`
      })
      .join('\n'),
    `Sent from ${walletLabel(wallet)}${records.length > 20 ? ' (latest 20)' : ''}`,
  )
}

export async function contactsMenu() {
  const action = await choose('Address book', [
    { value: 'list', label: 'Show contacts', hint: 'or search' },
    { value: 'add', label: 'Add a contact…' },
    { value: 'remove', label: 'Delete a contact…' },
  ])
  if (action === 'list') {
    const query = await ask('Search (blank for all)', { optional: true })
    const found = await searchContacts(query)
    if (!found.length) return p.log.info(query ? 'No contacts match.' : 'No contacts yet.')
    return p.note(
      found
        .map((c) => [`${c.name}${c.chain ? ` (chain ${c.chain})` : ''}`, `  ${c.address}`, ...(c.metadata.note || c.metadata.tags.length ? [`  ${[c.metadata.note, c.metadata.tags.map((t) => `#${t}`).join(' ')].filter(Boolean).join(' · ')}`] : [])].join('\n'))
        .join('\n'),
      'Contacts',
    )
  }
  if (action === 'add') {
    const name = await ask('Name')
    const address = await ask('Address or ENS name (resolved now)')
    const chain = await ask('Chain id (blank: any chain)', { optional: true, validate: (v) => (!v.trim() || /^\d+$/.test(v.trim()) ? undefined : 'A numeric chain id') })
    const tags = await ask('Tags, comma-separated', { optional: true })
    const note = await ask('Note', { optional: true })
    const added = await run(`Adding ${name}…`, () => addContact({ name, address, chain: chain ? Number(chain) : null, tags: tags.split(','), note }))
    return p.log.success(`Added ${added.name} (${added.address}) to the address book. It is offered when you pick who to send to.`)
  }
  const contacts = await loadContacts()
  if (!contacts.length) return p.log.info('No contacts yet.')
  const id = await choose('Delete which contact?', contacts.map((c) => ({ value: c.id, label: c.name, hint: c.address })))
  const removed = await removeContact(id)
  p.log.success(`Deleted ${removed.name} (${removed.address}) from the address book.`)
}
