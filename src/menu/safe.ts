import { formatUnits } from 'viem'
import { isPasskeyWallet, walletLabel } from '@/lib/wallet-meta'
import type { SafeRecord } from '@/types/safe'
import type { Wallet } from '@/types/wallet'
import { findToken } from '../lib/assets'
import { type ChainName, chainNames, chains } from '../lib/chains'
import { loadContacts } from '../lib/contacts'
import { WalletError } from '../lib/errors'
import { connect, rpc } from '../lib/network'
import {
  createSafe,
  deploySavedSafe,
  importSafe,
  planSafe,
  planSummary,
  prepareSafeDeployment,
  safeOnNetwork,
  thresholdLabel,
  thresholdWarnings,
} from '../lib/safe/create'
import { copyToClipboard } from '../lib/clipboard'
import {
  approvalLines,
  approvalReviewLines,
  executeApproval,
  listProposals,
  type PreparedApproval,
  type Proposal,
  parseRef,
  prepareApproval,
  readProposal,
  rejectionFor,
  rememberProposal,
  STATUS_TEXT,
  type ShareLink,
  shareLines,
  shareLink,
} from '../lib/safe/proposals'
import { executeSafeSend, prepareSafeSend, safeSendReviewLines } from '../lib/safe/safe-send'
import { loadSafes, removeSafe } from '../lib/safe/safes'
import type { Asset } from '../lib/send'
import { signsWithoutPassword } from '../lib/signer'
import type { MenuState } from '.'
import { andList, ranText, walletNamer } from '../lib/explain'
import { ask, choose, chooseMany, p, run, showOutcome, walletPassword, yes } from './kit'
import { PUBLIC_MESSAGE } from '../lib/message'

// Safe accounts in menu mode: the same steps as `ethnym safe`, one question at a time.

type SafeAction = 'list' | 'create' | 'send' | 'pending' | 'deploy' | 'import' | 'remove'

export async function safeMenu(state: MenuState) {
  const safes = await loadSafes()
  const action = await choose<SafeAction>('Safe accounts', [
    ...(safes.length ? [{ value: 'list' as const, label: 'Show a Safe', hint: 'signers, threshold, balance on each network' }] : []),
    { value: 'create', label: 'Create a Safe…', hint: 'the same address on every network' },
    ...(safes.length
      ? [
          { value: 'send' as const, label: 'Send from a Safe…', hint: 'runs it, or proposes it to the other signers' },
          { value: 'deploy' as const, label: 'Deploy a Safe on a network…' },
        ]
      : []),
    { value: 'pending', label: 'Pending transactions…', hint: "approve another signer's proposal from their link" },
    { value: 'import', label: 'Add an existing Safe…', hint: 'by address' },
    ...(safes.length ? [{ value: 'remove' as const, label: 'Forget a Safe…' }] : []),
  ])
  await safeActions[action](state, safes)
}

const safeActions: Record<SafeAction, (state: MenuState, safes: SafeRecord[]) => Promise<void>> = {
  list: showSafe,
  create: createMenu,
  send: sendFromSafe,
  pending: pendingMenu,
  deploy: deployMenu,
  import: importMenu,
  remove: removeMenu,
}

function pickSafe(safes: SafeRecord[], message: string): Promise<SafeRecord> {
  return choose(
    message,
    safes.map((s) => ({ value: s, label: s.name, hint: s.address })),
  )
}

const networkOptions = (preferred: ChainName[] = []) =>
  [...preferred, ...chainNames.filter((c) => !preferred.includes(c))].map((c) => ({ value: c, label: chains[c].name, hint: c }))

/** One network: the Safe's own first, then the rest. */
function pickNetwork(message: string, safe: SafeRecord, fallback: ChainName): Promise<ChainName> {
  const own = Object.keys(safe.networks) as ChainName[]
  return choose(message, networkOptions(own.length ? own : [fallback]))
}

async function pickNetworks(message: string, initial: ChainName): Promise<ChainName[]> {
  for (;;) {
    const picked = await chooseMany(`${message} (space to pick, enter when done)`, networkOptions([initial]))
    if (picked.length) return picked
    p.log.warn('Pick at least one network.')
  }
}

/** An address with the name of the wallet here that has it. */
const nameIn = (state: MenuState) => walletNamer(allWallets(state))

/** A Safe transaction that ran: what it did, then whether it was mined (a warning when it failed). */
function showRan(did: string, r: { status: 'success' | 'reverted' | null; hash: string; explorerUrl: string | null }) {
  const text = `${did}\n${ranText(r.status, r.hash, r.explorerUrl)}`
  if (r.status === 'reverted') p.log.warn(text)
  else p.log.success(text)
}

function allWallets(state: MenuState): Wallet[] {
  return [...state.wallets, ...(state.session && !state.wallets.some((w) => w.id === state.session!.id) ? [state.session] : [])]
}

async function showSafe(state: MenuState, safes: SafeRecord[]) {
  const safe = await pickSafe(safes, 'Which Safe?')
  const networks = Object.keys(safe.networks) as ChainName[]
  const rows = await run(`Reading ${safe.name}…`, async () => {
    const out: string[] = []
    for (const chain of networks.length ? networks : [state.chain]) {
      const network = await connect(chain)
      const s = await safeOnNetwork(safe, network)
      const balance = await rpc(() => network.client.getBalance({ address: safe.address as `0x${string}` }))
      out.push(
        '',
        `${chains[chain].name}: ${s.deployed ? `deployed, v${s.version}` : 'not deployed yet (it deploys with its first transaction)'}`,
        `  ${formatUnits(balance, 18)} ${chains[chain].nativeCurrency.symbol} · ${thresholdLabel(s.threshold, s.owners.length)} · nonce ${s.nonce}`,
        ...s.owners.map((o) => `  ${o}${labelFor(state, o)}`),
        ...s.warnings.map((w) => `  Note: ${w}`),
      )
    }
    return out
  })
  p.note([safe.address, ...rows].join('\n'), safe.name)
}

function labelFor(state: MenuState, address: string): string {
  const wallet = allWallets(state).find((w) => w.address.toLowerCase() === address.toLowerCase())
  return wallet ? `  ${walletLabel(wallet)} (on this device)` : ''
}

async function createMenu(state: MenuState) {
  const name = await ask('Name for the Safe', { placeholder: 'Treasury' })
  const contacts = await loadContacts()
  const picked = await chooseMany<string>('Signers from this device and your contacts (space to pick, enter when done)', [
    ...allWallets(state)
      .filter((w) => !isPasskeyWallet(w))
      .map((w) => ({ value: w.address, label: walletLabel(w), hint: w.address })),
    ...contacts.map((c) => ({ value: c.address, label: c.name, hint: c.address })),
  ])
  const owners = [...picked]
  for (;;) {
    const more = await ask(owners.length ? 'Another signer (blank when done)' : 'A signer: address or ENS name', { optional: owners.length > 0, placeholder: 'alice.eth' })
    if (!more) break
    owners.push(more)
  }
  const threshold = Number(
    await choose(
      'How many signers must sign each transaction?',
      owners.map((_, i) => ({ value: String(i + 1), label: thresholdLabel(i + 1, owners.length), hint: thresholdWarnings(i + 1, owners.length).length ? 'see the note when reviewing' : undefined })),
      // A majority by default.
      String(Math.floor(owners.length / 2) + 1),
    ),
  )
  const networks = await pickNetworks('Networks to use it on', state.chain)
  const salt = await ask('Salt nonce (blank: the first free address)', { optional: true, validate: (v) => (!v.trim() || /^\d+$/.test(v.trim()) ? undefined : 'A whole number') })

  const plan = await run('Working out its address…', () => planSafe({ owners, threshold, chains: networks, saltNonce: salt ? BigInt(salt) : undefined }), (planned) => `Address: ${planned.address}`)
  p.note([...planSummary(plan, name), ...thresholdWarnings(plan.threshold, plan.owners.length).map((w) => `Note: ${w}`)].join('\n'), 'Review')
  if (!(await yes('Create it?', false))) return
  let safe = await createSafe(plan, name)
  p.log.success(`Created ${safe.name}: ${safe.address}\nIt deploys on a network with its first transaction there, or when you deploy it from this menu.`)

  const payer = state.active
  if (!payer || isPasskeyWallet(payer) || state.offline) return
  const now = await chooseMany<ChainName>(`Deploy it now, paid by ${walletLabel(payer)}? (pick none to pay later)`, networkOptions(networks).filter((o) => networks.includes(o.value)))
  for (const chain of now) safe = await deployOn(state, safe, chain, payer)
}

async function deployOn(state: MenuState, safe: SafeRecord, chain: ChainName, payer: Wallet): Promise<SafeRecord> {
  const prepared = await run(`Preparing to deploy on ${chains[chain].name}…`, () => prepareSafeDeployment({ safe, chain, payer }), () => 'Ready to review')
  if (!prepared.send) {
    const { safe: updated } = await deploySavedSafe(safe, prepared)
    p.log.info(`${safe.name} is already deployed on ${chains[chain].name}.`)
    return updated
  }
  p.note([`Deploy ${safe.name} on ${chains[chain].name}`, `Address: ${safe.address}`, `Paid by: ${walletLabel(payer)}`, `         ${payer.address}`, ...prepared.send.description].join('\n'), 'Review')
  if (!(await yes('Sign and send it?', false))) return safe
  const password = (await signsWithoutPassword(payer)) ? undefined : await walletPassword(payer)
  const { safe: updated, result } = await run('Deploying…', () => deploySavedSafe(safe, prepared, { password }), () => `Deployed on ${chains[chain].name}`)
  if (result) showOutcome(`Deployed the Safe ${safe.name} on ${chains[chain].name}, at ${safe.address}; ${walletLabel(payer)} paid for it.`, result)
  return updated
}

async function deployMenu(state: MenuState, safes: SafeRecord[]) {
  const safe = await pickSafe(safes.filter((s) => s.setup), 'Deploy which Safe? (Safes added by address can only be used where they are)')
  const payer = state.active
  if (!payer || isPasskeyWallet(payer)) throw new WalletError('NO_WALLET_SELECTED', 'Select a wallet to pay for it first, in Wallets')
  const chain = await choose('On which network? Any network gives the same address', networkOptions([state.chain]))
  await deployOn(state, safe, chain, payer)
}

async function sendFromSafe(state: MenuState, safes: SafeRecord[]) {
  const safe = await pickSafe(safes, 'Send from which Safe?')
  const chain = await pickNetwork('On which network?', safe, state.chain)
  const symbol = chains[chain].nativeCurrency.symbol
  const kind = await choose('What do you want to send?', [
    { value: 'native', label: symbol },
    { value: 'erc20', label: 'A token', hint: 'symbol or contract address' },
    { value: 'erc721', label: 'An NFT', hint: 'collection address and token id' },
  ])
  let asset: Asset = { kind: 'native' }
  if (kind === 'erc20') asset = { kind: 'erc20', token: await findToken(chain, await ask('Token symbol or contract address')) }
  if (kind === 'erc721') {
    const contract = (await ask('Collection contract address')) as `0x${string}`
    const id = await ask('Token id', { validate: (v) => (/^\d+$/.test(v.trim()) ? undefined : 'A whole number') })
    asset = { kind: 'erc721', contract, tokenId: BigInt(id) }
  }
  const to = await ask('Send to: address, ENS name, wallet or contact', { placeholder: 'vitalik.eth' })
  const amount =
    asset.kind === 'erc721'
      ? undefined
      : await ask(`Amount of ${asset.kind === 'erc20' ? asset.token.symbol : symbol}`, {
          placeholder: 'max for everything the Safe holds',
          validate: (v) => (/^(max|\d+(\.\d+)?)$/i.test(v.trim()) ? undefined : 'A number like 0.5, or max'),
        })
  const message = asset.kind === 'native' ? await ask('Message (optional; anyone can read it, on-chain, for good)', { optional: true, placeholder: 'enter to skip' }) : undefined
  const prepared = await run(
    `Checking the send from ${safe.name}…`,
    () => prepareSafeSend({ safe, chain, to, asset, amount, message, wallets: allWallets(state), executor: state.active && !isPasskeyWallet(state.active) ? state.active : undefined }),
    () => 'Ready to review',
  )
  const known = prepared.recipient.ensName ?? prepared.recipient.walletLabel
  p.note(
    [
      `From the Safe ${safe.name}`,
      ...prepared.description,
      ...(known ? [`(${known} is ${prepared.recipient.address})`] : []),
      ...(prepared.message ? [PUBLIC_MESSAGE] : []),
      ...safeSendReviewLines(prepared),
    ].join('\n'),
    'Review',
  )
  if (!(await yes(prepared.mode === 'execute' ? 'Sign and send it?' : 'Approve it on-chain?', false))) return
  const passwords = await passwordsFor(new Set([...prepared.signers, prepared.executor]))
  const result = await run(prepared.mode === 'execute' ? 'Signing…' : 'Approving on-chain…', () => executeSafeSend(prepared, { passwords }), (r) =>
    r.mode === 'proposed' ? 'Approved' : r.status === 'success' ? 'Confirmed' : r.status === 'reverted' ? 'Reverted' : 'Sent',
  )
  if (result.mode === 'proposed') await offerShare(result.approvedBy.length, result.threshold, result.share)
  else {
    const name = nameIn(state)
    const deployedToo = result.deployed ? ` It deployed the Safe on ${chains[chain].name} too.` : ''
    showRan(`Sent from the Safe ${safe.name} on ${chains[chain].name}, signed by ${andList(result.signers.map(name))}. ${name(result.executor)} sent it and paid the fee.${deployedToo}`, result)
  }
}

async function passwordsFor(wallets: Iterable<Wallet>): Promise<Record<string, string>> {
  const passwords: Record<string, string> = {}
  for (const wallet of wallets) {
    if (!(await signsWithoutPassword(wallet))) passwords[wallet.id] = await walletPassword(wallet)
  }
  return passwords
}

/** After approving: the link for the other signers, and a copy of it on the clipboard. */
async function offerShare(approved: number, threshold: number, share: ShareLink) {
  if (approved >= threshold) {
    p.log.success(`Approved: ${approved} of ${threshold}. It has every approval it needs: open it from Pending transactions to run it.`)
    return
  }
  p.note(shareLines(share).join('\n'), `Approved: ${approved} of ${threshold}`)
  if (await yes('Copy the command to the clipboard?', true)) {
    p.log.info((await copyToClipboard(share.command)) ? 'Copied.' : "Couldn't reach the clipboard here: copy it from above.")
  }
}

// ── Proposals: approve, run or reject what a signer proposed ─────────────────

async function pendingMenu(state: MenuState, safes: SafeRecord[]) {
  const listed = await run('Reading the proposals saved here from the chain…', () => listProposals(), (l) => `${l.length} waiting`)
  const nameOf = (address: string) => safes.find((s) => s.address.toLowerCase() === address.toLowerCase())?.name ?? address
  const choice = await choose<string>('Pending Safe transactions', [
    ...listed
      .filter((l) => l.proposal)
      .map((l) => ({
        value: l.record.id,
        label: `${nameOf(l.record.safe)} · nonce ${l.record.tx.nonce} · ${l.proposal!.approvedBy.length} of ${l.proposal!.state.threshold}`,
        hint: `${STATUS_TEXT[l.proposal!.status]} · ${l.record.chain}`,
      })),
    { value: 'paste', label: 'Open a link from another signer…', hint: 'base:0x…, an explorer link, or a transaction hash' },
  ])
  let proposal: Proposal
  let share: ShareLink | null
  if (choice === 'paste') {
    const link = await ask('The link they sent', {
      placeholder: 'base:0x…',
      validate: (v) => {
        try {
          parseRef(v)
          return undefined
        } catch (error) {
          return (error as Error).message
        }
      },
    })
    proposal = await run('Reading the proposal from the chain…', () => readProposal(link), () => 'Found it')
    await rememberProposal({ chain: proposal.chain, safe: proposal.safe, tx: proposal.tx, approvals: [proposal.source!.txHash] })
    share = shareLink(proposal.chain, proposal.source!.txHash)
  } else {
    const picked = listed.find((l) => l.record.id === choice)!
    proposal = picked.proposal!
    share = picked.share
  }
  await proposalActions(state, proposal, share)
}

async function proposalActions(state: MenuState, proposal: Proposal, share: ShareLink | null) {
  const wallets = allWallets(state)
  p.note(
    [...proposal.description, ...approvalLines(proposal, wallets), `Status: ${STATUS_TEXT[proposal.status]}`, ...(share ? ['', ...shareLines(share)] : [])].join('\n'),
    `Safe ${proposal.safe}`,
  )
  if (proposal.status === 'done') return
  const action = await choose<'approve' | 'copy' | 'reject' | 'back'>('What now?', [
    { value: 'approve', label: proposal.status === 'ready' ? 'Run it' : 'Approve it', hint: 'on-chain, with the signers on this device' },
    ...(share ? [{ value: 'copy' as const, label: 'Copy the link', hint: 'to send the other signers' }] : []),
    { value: 'reject', label: 'Reject it…', hint: 'an empty transaction at the same nonce, so it can never run' },
    { value: 'back', label: 'Back' },
  ])
  if (action === 'back') return
  if (action === 'copy') {
    p.log.info((await copyToClipboard(share!.command)) ? 'Copied.' : "Couldn't reach the clipboard here: copy it from above.")
    return
  }
  const target = action === 'reject' ? await run('Preparing the rejection…', () => rejectionFor(proposal), () => 'Ready') : proposal
  const executor = state.active && !isPasskeyWallet(state.active) ? state.active : undefined
  const prepared = await run('Working out the fees…', () => prepareApproval({ proposal: target, wallets, executor }), () => 'Ready to review')
  await runApproval(state, prepared, action === 'reject' ? `Reject nonce ${proposal.tx.nonce} of the Safe` : 'Review')
}

async function runApproval(state: MenuState, prepared: PreparedApproval, title: string) {
  p.note([...prepared.proposal.description, ...approvalReviewLines(prepared)].join('\n'), title)
  if (!(await yes(prepared.mode === 'approve' ? 'Approve it on-chain?' : 'Sign and run it?', false))) return
  const wallets = prepared.mode === 'approve' ? prepared.approvals.map((a) => a.wallet) : [...prepared.execution!.signers, prepared.execution!.executor]
  const passwords = await passwordsFor(new Set(wallets))
  const result = await run(prepared.mode === 'approve' ? 'Approving on-chain…' : 'Signing…', () => executeApproval(prepared, { passwords }), (r) =>
    r.mode === 'approve' ? 'Approved' : r.status === 'success' ? 'Confirmed' : 'Sent',
  )
  if (result.mode === 'approve') await offerShare(result.approvedBy.length, result.threshold, result.share)
  else {
    const name = nameIn(state)
    showRan(`Ran transaction number ${prepared.proposal.tx.nonce} of the Safe ${name(result.safe)} on ${chains[result.chain].name}, with the signatures of ${andList(result.signers.map(name))}. ${name(result.executor)} sent it and paid the fee.`, result)
  }
}

async function importMenu(state: MenuState) {
  const address = await ask('Safe address', { placeholder: '0x…' })
  const name = await ask('Name for it')
  const networks = await pickNetworks('Networks to look on', state.chain)
  const { safe } = await run(`Looking for the Safe on ${networks.length} network${networks.length === 1 ? '' : 's'}…`, () => importSafe({ address, name, chains: networks }))
  p.log.success(
    `Added the Safe ${safe.name} (${safe.address}), found deployed on ${andList(Object.keys(safe.networks).map((c) => chains[c as ChainName].name))}. Added by address, ethnym can use it only where it is deployed.`,
  )
}

async function removeMenu(_state: MenuState, safes: SafeRecord[]) {
  const safe = await pickSafe(safes, 'Forget which Safe?')
  const reserved = Object.entries(safe.networks)
    .filter(([, n]) => n.status === 'counterfactual')
    .map(([c]) => chains[c as ChainName].name)
  if (reserved.length && safe.setup) {
    p.note(
      [
        `${safe.name} isn't deployed on ${reserved.join(', ')} yet.`,
        'To move funds sent there later, create it again with these exact settings:',
        `${thresholdLabel(safe.setup.threshold, safe.setup.owners.length)}, salt nonce ${safe.setup.saltNonce}, signers in this order:`,
        ...safe.setup.owners.map((o) => `  ${o}`),
      ].join('\n'),
      'Before you forget it',
    )
  }
  if (!(await yes(`Forget ${safe.name} (${safe.address}) on this device? Nothing changes on-chain.`, false))) return
  await removeSafe(safe.id)
  p.log.success(`Forgot the Safe ${safe.name} on this device. Nothing changed on-chain: add it again by its address, ${safe.address}, to use it here.`)
}
