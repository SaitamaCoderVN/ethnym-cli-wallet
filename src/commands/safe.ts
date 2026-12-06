import { Cli, z } from 'incur'
import { type Address, formatUnits, getAddress } from 'viem'
import { walletLabel } from '@/lib/wallet-meta'
import type { SafeRecord } from '@/types/safe'
import { findToken } from '../lib/assets'
import { type ChainName, chainNames, chains } from '../lib/chains'
import { WalletError } from '../lib/errors'
import { connect, rpc } from '../lib/network'
import { canPrompt, confirm } from '../lib/prompt'
import {
  createSafe,
  deploySavedSafe,
  importSafe,
  type PreparedDeployment,
  planSafe,
  planSummary,
  prepareSafeDeployment,
  type SafePlan,
  safeOnNetwork,
  thresholdLabel,
  thresholdWarnings,
} from '../lib/safe/create'
import {
  approvalLines,
  approvalReviewLines,
  executeApproval,
  listProposals,
  type PreparedApproval,
  type Proposal,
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
import { findSafe, loadSafes, removeSafe, setSafeNetwork } from '../lib/safe/safes'
import type { Asset } from '../lib/send'
import { loadWallets, resolveWallet } from '../lib/wallets'
import { readyToSign } from '../lib/signer'
import type { Wallet } from '@/types/wallet'
import { PUBLIC_MESSAGE } from '../lib/message'
import { andList, columns, count, explained, explorerLine, type Next, named, type Said, said, shellWord } from './explain'
import { chainFrom, confirmOrYes, messageOption, passwordFileOption, speedOption, waitOption } from './shared'

/** Names for addresses: a wallet's label, or a Safe's name, when it is saved here. */
async function namer(): Promise<(address: string) => string> {
  const [wallets, safes] = await Promise.all([loadWallets(), loadSafes()])
  const names = new Map([...wallets.map((w) => [w.address.toLowerCase(), walletLabel(w)] as const), ...safes.map((x) => [x.address.toLowerCase(), x.name] as const)])
  return (address) => named(address, names.get(address.toLowerCase()))
}

/** A network's name, from its key as saved: "base" is Base. */
const chainTitle = (key: string) => Object.entries(chains).find(([k]) => k === key)?.[1].name ?? key

/** A mined Safe transaction's fate, for a person. */
function ranText(status: 'success' | 'reverted' | null, hash: string | null, explorerUrl: string | null): string {
  const state = status === 'success' ? 'It was mined, and succeeded.' : status === 'reverted' ? 'It was mined but failed (reverted): nothing moved.' : 'It is waiting to be mined.'
  return `${state}${hash ? `\nTransaction: ${hash}` : ''}${explorerLine(explorerUrl)}`
}

/** What the other signers need, or that it can run now. */
function stillNeeded(approved: number, threshold: number, share: ShareLink | null): string {
  if (approved >= threshold) return 'It has every approval it needs: the next signer to open the link runs it, or anyone runs `ethnym safe execute` with the link.'
  return share ? shareLines(share).join('\n') : ''
}

/**
 * The wallets to sign with. Without a terminal or a password file, a locked
 * wallet can't sign: it's left out, so the others propose and it approves from
 * the link later (readyToSign).
 */
async function signable(passwordFile: string | undefined): Promise<{ wallets?: Wallet[]; locked?: Wallet[] }> {
  if (canPrompt() || passwordFile) return {}
  const { ready, locked } = await readyToSign(await loadWallets())
  return { wallets: ready, locked }
}

export const safe = Cli.create('safe', {
  description:
    "Safe accounts (multisig): create one with the same address on every network, deploy it, and send from it. Signers on other devices approve on-chain from a link (safe approve). Works over RPC only, with no Safe service.",
})

const readOnly = { annotations: { readOnlyHint: true } } as const

/** --chain, repeatable or comma-separated. */
const chainsOption = z
  .array(z.string())
  .optional()
  .describe(`Networks: repeat --chain or separate with commas (${chainNames.join(', ')}). Default: your default chain`)

async function chainsFrom(values: string[] | undefined): Promise<ChainName[]> {
  const names = (values ?? []).flatMap((v) => v.split(',')).map((v) => v.trim().toLowerCase()).filter(Boolean)
  if (!names.length) return [await chainFrom(undefined)]
  const unknown = names.filter((n) => !(chainNames as string[]).includes(n))
  if (unknown.length) throw new WalletError('INVALID_INPUT', `Unknown network: ${unknown.join(', ')}`, { hint: `Networks: ${chainNames.join(', ')}` })
  return [...new Set(names)] as ChainName[]
}

const planOptions = {
  owner: z.array(z.string()).describe('A signer: address, ENS name, wallet label or contact name. Repeat --owner, or separate with commas'),
  threshold: z.coerce.number().int().describe('How many signers must sign each transaction'),
  chain: chainsOption,
  saltNonce: z.string().optional().describe('A fixed salt nonce (default: the first one whose address is free on every network)'),
}

const planOutput = z.object({
  address: z.string().describe('The Safe address, the same on every network'),
  version: z.string(),
  threshold: z.number(),
  owners: z.array(z.object({ address: z.string(), label: z.string().nullable() })),
  saltNonce: z.string(),
  networks: z.array(z.object({ chain: z.string(), address: z.string(), status: z.enum(['available', 'deployed', 'unchecked']) })),
  warnings: z.array(z.string()),
})

async function plan(options: { owner: string[]; threshold: number; chain?: string[] | undefined; saltNonce?: string | undefined }): Promise<SafePlan> {
  if (options.saltNonce !== undefined && !/^\d+$/.test(options.saltNonce.trim())) throw new WalletError('INVALID_INPUT', 'The salt nonce must be a whole number')
  return planSafe({
    owners: options.owner.flatMap((o) => o.split(',')),
    threshold: options.threshold,
    chains: await chainsFrom(options.chain),
    saltNonce: options.saltNonce === undefined ? undefined : BigInt(options.saltNonce.trim()),
  })
}

function planJson(p: SafePlan) {
  return {
    address: p.address,
    version: p.setup.version,
    threshold: p.threshold,
    owners: p.owners.map((o) => ({ address: o.address, label: o.walletLabel ?? o.ensName })),
    saltNonce: p.saltNonce.toString(),
    networks: p.networks.map((n) => ({ chain: n.chain, address: n.address, status: n.status })),
    warnings: thresholdWarnings(p.threshold, p.owners.length),
  }
}

safe.command('predict', {
  description:
    "Work out a new Safe's address on each network, without saving or sending anything: what `safe create` would make. Checks Safe's contracts are on every network",
  options: z.object(planOptions),
  mcp: readOnly,
  output: planOutput,
  examples: [{ options: { owner: ['Main', 'alice.eth', '0x…'], threshold: 2, chain: ['ethereum', 'base', 'arbitrum'] }, description: '2 out of 3, on three networks' }],
  run: explained(async ({ options }) => {
    const p = await plan(options)
    const notes = thresholdWarnings(p.threshold, p.owners.length).map((w) => `Note: ${w}`)
    return said(planJson(p), {
      text: [...planSummary(p), ...notes, 'Nothing was saved or sent: this is what `ethnym safe create` would make.'].join('\n'),
      next: [{ command: 'safe create --name <name> <the same --owner, --threshold and --chain>', description: 'create it' }],
    })
  }),
})

const networkResult = z.object({
  chain: z.string(),
  status: z.enum(['counterfactual', 'deployed']).describe('counterfactual: the address is reserved, and the Safe is deployed with its first transaction there'),
  txHash: z.string().nullable(),
  explorerUrl: z.string().nullable(),
})

safe.command('create', {
  description:
    'Create a Safe account, the way Safe{Wallet} does: v1.5.0, the same address on every network. It shows the address on each network before saving. Deploys now on the networks in --deploy; elsewhere it deploys with its first transaction',
  options: z.object({
    name: z.string().describe('A name for the Safe'),
    ...planOptions,
    deploy: z.array(z.string()).optional().describe('Networks to deploy on now (repeat or comma-separate). Default: none, pay later'),
    wallet: z.string().optional().describe('Wallet that pays to deploy (default: the selected wallet)'),
    speed: speedOption,
    yes: z.boolean().optional().describe("Don't ask before creating. Required without a terminal"),
    passwordFile: passwordFileOption,
  }),
  alias: { yes: 'y' },
  output: planOutput.extend({ id: z.string(), name: z.string(), deployments: z.array(networkResult) }),
  run: explained(async ({ options }) => {
    const p = await plan(options)
    const deployOn = options.deploy?.length ? await chainsFrom(options.deploy) : []
    const notPlanned = deployOn.filter((c) => !p.networks.some((n) => n.chain === c))
    if (notPlanned.length) throw new WalletError('INVALID_INPUT', `--deploy ${notPlanned.join(', ')} isn't among the networks in --chain`)
    const payer = deployOn.length ? (await resolveWallet(options.wallet)).wallet : undefined
    const deployments: PreparedDeployment[] = []
    for (const chain of deployOn) deployments.push(await prepareSafeDeployment({ safe: { name: options.name, address: p.address, setup: p.setup }, chain, payer: payer!, speed: options.speed }))

    if (!options.yes) {
      if (!canPrompt()) throw new WalletError('TTY_REQUIRED', 'Creating a Safe needs confirmation', { hint: 'Check the addresses with `ethnym safe predict`, then pass --yes.' })
      const lines = [...planSummary(p, options.name), ...thresholdWarnings(p.threshold, p.owners.length).map((w) => `Note: ${w}`)]
      for (const d of deployments) {
        if (d.send) lines.push(`Deploy now on ${chains[d.chain].name}, paid by ${walletLabel(payer!)}: ${d.send.description.find((l) => l.startsWith('Max network fee')) ?? ''}`)
      }
      const later = p.networks.filter((n) => !deployOn.includes(n.chain)).map((n) => chains[n.chain].name)
      if (later.length) lines.push(`Deployed with its first transaction on: ${later.join(', ')}`)
      process.stderr.write(`\n${lines.join('\n')}\n\n`)
      if (!(await confirm(deployments.some((d) => d.send) ? 'Create it and deploy?' : 'Create it?'))) throw new WalletError('INVALID_INPUT', 'Cancelled')
    }

    let record = await createSafe(p, options.name)
    const results = []
    for (const d of deployments) {
      const { safe: updated, result } = await deploySavedSafe(record, d, { passwordFile: options.passwordFile })
      record = updated
      results.push({ chain: d.chain, status: 'deployed' as const, txHash: result?.hash ?? null, explorerUrl: result?.explorerUrl ?? null })
    }
    const deployed = new Set(results.map((r) => r.chain))
    const data = {
      ...planJson(p),
      id: record.id,
      name: record.name,
      deployments: [
        ...results,
        ...p.networks.filter((n) => !deployed.has(n.chain)).map((n) => ({ chain: n.chain, status: 'counterfactual' as const, txHash: null, explorerUrl: null })),
      ],
    }
    const where = data.deployments.map((d) =>
      d.status === 'deployed'
        ? `  ${chains[d.chain].name}: deployed now${d.explorerUrl ? `, ${d.explorerUrl}` : ''}`
        : `  ${chains[d.chain].name}: reserved, and deployed with its first transaction there`,
    )
    const name = shellWord(record.name)
    return said(data, {
      text: [
        `Created the Safe ${record.name}: ${thresholdLabel(p.threshold, p.owners.length)} must sign each transaction.`,
        `Its address, the same on every network: ${p.address}`,
        ...where,
        `Funds can be sent to it on those networks now. To create it again (say, after \`ethnym safe remove\`), use the same signers in the same order, the same threshold, and salt nonce ${p.saltNonce}.`,
      ].join('\n'),
      next: [
        { command: `safe info ${name}`, description: 'read it on each network' },
        { command: `safe send ${name} <amount> <to>`, description: 'send from it' },
      ],
    })
  }),
})

const safeSummary = z.object({
  id: z.string(),
  name: z.string(),
  address: z.string(),
  version: z.string().nullable(),
  threshold: z.number().nullable().describe('From its setup; null for an imported Safe (see `safe info`)'),
  owners: z.array(z.string()).nullable(),
  imported: z.boolean().describe('Added by address: its setup is unknown, so it can only be used where it is deployed'),
  networks: z.array(z.object({ chain: z.string(), status: z.enum(['counterfactual', 'deployed']) })),
})

function summarizeSafe(s: SafeRecord) {
  return {
    id: s.id,
    name: s.name,
    address: s.address,
    version: s.setup?.version ?? null,
    threshold: s.setup?.threshold ?? null,
    owners: s.setup?.owners ?? null,
    imported: !s.setup,
    networks: Object.entries(s.networks).map(([chain, n]) => ({ chain, status: n.status })),
  }
}

safe.command('list', {
  description: 'List the Safe accounts saved here, with full addresses and where each is deployed',
  mcp: readOnly,
  output: z.object({ safes: z.array(safeSummary) }),
  run: explained(async () => {
    const safes = (await loadSafes()).map(summarizeSafe)
    if (!safes.length) {
      return said({ safes }, {
        text: 'No Safe accounts are saved here.',
        next: [
          { command: 'safe create --name <name> --owner <signer> --threshold <n>', description: 'make one' },
          { command: 'safe import <address> --name <name>', description: 'add one that exists' },
        ],
      })
    }
    const rows = safes.map((x) => [
      x.name,
      x.address,
      x.threshold === null || !x.owners ? 'imported by address' : thresholdLabel(x.threshold, x.owners.length),
      x.networks.map((n) => `${chainTitle(n.chain)}${n.status === 'deployed' ? '' : ' (not deployed yet)'}`).join(', '),
    ])
    return said({ safes }, `${count(safes.length, 'Safe account is', 'Safe accounts are')} saved here:\n${columns(rows)}`)
  }),
})

safe.command('info', {
  description: 'Read a Safe on each of its networks: version, signers, threshold, nonce, balance, and modules or guards that can act around the signers',
  args: z.object({ safe: z.string().describe('Safe name, address or id') }),
  options: z.object({ chain: chainsOption.describe('Networks to read (default: the ones it is saved with)') }),
  mcp: readOnly,
  output: z.object({
    name: z.string(),
    address: z.string(),
    networks: z.array(
      z.object({
        chain: z.string(),
        deployed: z.boolean(),
        version: z.string().nullable(),
        threshold: z.number(),
        owners: z.array(z.string()),
        nonce: z.string(),
        balance: z.string().describe('Native currency, decimal'),
        symbol: z.string(),
        modules: z.array(z.string()),
        guard: z.string().nullable(),
        fallbackHandler: z.string().nullable(),
        warnings: z.array(z.string()),
      }),
    ),
  }),
  run: explained(async ({ args, options }) => {
    const s = await findSafe(args.safe)
    const wanted = options.chain?.length ? await chainsFrom(options.chain) : (Object.keys(s.networks) as ChainName[])
    const networks = []
    for (const chain of wanted) {
      const network = await connect(chain)
      const state = await safeOnNetwork(s, network)
      const balance = await rpc(() => network.client.getBalance({ address: s.address as Address }))
      networks.push({
        chain,
        deployed: state.deployed,
        version: state.version,
        threshold: state.threshold,
        owners: state.owners,
        nonce: state.nonce.toString(),
        balance: formatUnits(balance, 18),
        symbol: chains[chain].nativeCurrency.symbol,
        modules: state.modules,
        guard: state.guard,
        fallbackHandler: state.fallbackHandler,
        warnings: [...(state.counterfactual ? ['Not deployed yet: it will be with its first transaction (or `ethnym safe deploy`)'] : []), ...state.warnings],
      })
      // Keep the saved status in step with the chain.
      if (state.deployed && s.networks[chain]?.status !== 'deployed') await setSafeNetwork(s.id, chain, { ...s.networks[chain], status: 'deployed' })
    }
    const name = await namer()
    const parts = networks.map((n) => {
      const head = n.deployed
        ? `On ${chains[n.chain].name}: Safe v${n.version ?? '?'}, ${thresholdLabel(n.threshold, n.owners.length)}, ${n.nonce} transactions run so far, holding ${n.balance} ${n.symbol}.`
        : `On ${chains[n.chain].name}: not deployed yet, holding ${n.balance} ${n.symbol}. It is deployed with its first transaction, or with \`ethnym safe deploy\`.`
      const extra = [
        ...n.owners.map((o) => `  signer ${name(o)}`),
        ...n.modules.map((m) => `  module ${m}: it can move funds without the signers`),
        ...(n.guard ? [`  guard ${n.guard}: it checks every transaction, and can block them`] : []),
        ...n.warnings.filter((w) => n.deployed || !w.startsWith('Not deployed')).map((w) => `  Warning: ${w}`),
      ]
      return [head, ...extra].join('\n')
    })
    return said({ name: s.name, address: s.address, networks }, `The Safe ${s.name}, ${s.address}:\n${parts.join('\n\n')}`)
  }),
})

safe.command('import', {
  description: 'Add an existing Safe by address. It is looked up on each network (default: all of them) and saved with the ones it is deployed on',
  args: z.object({ address: z.string().describe('The Safe address (or an ENS name)') }),
  options: z.object({
    name: z.string().describe('A name for the Safe'),
    chain: chainsOption.describe('Networks to look on (default: all supported)'),
  }),
  output: safeSummary,
  run: explained(async ({ args, options }) => {
    const wanted = options.chain?.length ? await chainsFrom(options.chain) : [...chainNames]
    const { safe: record } = await importSafe({ address: args.address, name: options.name, chains: wanted })
    const summary = summarizeSafe(record)
    const on = andList(summary.networks.map((n) => chainTitle(n.chain)))
    return said(summary, {
      text: `Added the Safe ${record.name} (${record.address}), found deployed on ${on}. Added by address, ethnym can use it only where it is deployed.`,
      next: [{ command: `safe info ${shellWord(record.name)}`, description: 'see its signers and balance' }],
    })
  }),
})

safe.command('deploy', {
  description:
    'Deploy a Safe on a network now, at its address. Any network works for a Safe created here, including ones it was not created for',
  args: z.object({ safe: z.string().describe('Safe name, address or id') }),
  options: z.object({
    chain: z.enum(chainNames).optional().describe('Network (default: your default chain)'),
    wallet: z.string().optional().describe('Wallet that pays (default: the selected wallet)'),
    speed: speedOption,
    yes: z.boolean().optional().describe("Don't ask first. Required without a terminal"),
    passwordFile: passwordFileOption,
  }),
  alias: { yes: 'y' },
  output: networkResult.extend({ address: z.string(), alreadyDeployed: z.boolean() }),
  run: explained(async ({ args, options }) => {
    const s = await findSafe(args.safe)
    const chain = await chainFrom(options.chain)
    const { wallet } = await resolveWallet(options.wallet)
    const prepared = await prepareSafeDeployment({ safe: s, chain, payer: wallet, speed: options.speed })
    if (prepared.send) {
      const lines = [`Deploy ${s.name} on ${chains[chain].name}`, `Address: ${s.address}`, `Paid by: ${walletLabel(wallet)}  ${wallet.address}`, ...prepared.send.description]
      if (!options.yes && canPrompt()) process.stderr.write(`\n${lines.join('\n')}\n\n`)
      await confirmOrYes('Deploy it?', options.yes)
    }
    const { result } = await deploySavedSafe(s, prepared, { passwordFile: options.passwordFile })
    const data = { chain, address: s.address, status: 'deployed' as const, alreadyDeployed: !result, txHash: result?.hash ?? null, explorerUrl: result?.explorerUrl ?? null }
    return said(
      data,
      result
        ? `Deployed the Safe ${s.name} on ${chains[chain].name}, at ${s.address}; ${walletLabel(wallet)} paid for it.\nTransaction: ${result.hash}${explorerLine(result.explorerUrl)}`
        : `The Safe ${s.name} was already deployed on ${chains[chain].name}, at ${s.address}: nothing to do.`,
    )
  }),
})

const shareOutput = z.object({
  ref: z.string().describe('The link: network and approval transaction, like base:0x…'),
  command: z.string().describe('The command another signer runs to approve'),
  explorerUrl: z.string().nullable().describe('The approval on the explorer: ethnym reads this link too'),
})

const approvalSentOutput = z.object({ signer: z.string(), hash: z.string(), explorerUrl: z.string().nullable() })

const proposalOutput = z.object({
  chain: z.string(),
  safe: z.string(),
  safeTxHash: z.string(),
  nonce: z.string(),
  status: z.enum(['waiting', 'ready', 'queued', 'done']).nullable().describe('waiting: needs approvals. ready: has enough. queued: an earlier nonce must run first. done: its nonce was used'),
  statusText: z.string().nullable(),
  description: z.array(z.string()).describe('What it does, read from the chain'),
  approvedBy: z.array(z.string()),
  threshold: z.number().nullable(),
  owners: z.array(z.string()),
  proposedBy: z.string().nullable(),
  share: shareOutput.nullable(),
})

function summarizeProposal(proposal: Proposal, share: ShareLink | null) {
  return {
    chain: proposal.chain,
    safe: proposal.safe,
    safeTxHash: proposal.safeTxHash,
    nonce: proposal.tx.nonce.toString(),
    status: proposal.status,
    statusText: STATUS_TEXT[proposal.status],
    description: proposal.description,
    approvedBy: proposal.approvedBy,
    threshold: proposal.state.threshold,
    owners: proposal.state.owners,
    proposedBy: proposal.source?.from ?? null,
    share,
  }
}

const safeSendOutput = z.object({
  mode: z.enum(['executed', 'proposed']).describe('executed: it ran. proposed: the signers here approved it on-chain, and the others approve from `share`'),
  hash: z.string().nullable().describe('The transaction that ran it, when executed'),
  status: z.enum(['success', 'reverted']).nullable(),
  explorerUrl: z.string().nullable(),
  safe: z.string(),
  safeTxHash: z.string(),
  signers: z.array(z.string()).describe('Executed: the signers it ran with. Proposed: the signers here who approved'),
  executor: z.string().nullable(),
  deployed: z.boolean().describe('The Safe was deployed on the network by this send'),
  approvals: z.array(approvalSentOutput).describe('Proposed: the approval transactions sent from here'),
  approvedBy: z.array(z.string()).describe('Proposed: every signer who has approved so far'),
  threshold: z.number(),
  share: shareOutput.nullable().describe('Proposed: what to send the other signers'),
  chain: z.string(),
  to: z.string(),
  amount: z.string(),
  symbol: z.string(),
  message: z.string().nullable().describe('The message sent with it, or null'),
})

safe.command('send', {
  description:
    "Send ETH or a token from a Safe. When this device holds enough of its signers, each signs and one wallet sends it, paying the fee; on a network where the Safe isn't deployed yet, that transaction deploys it too. Otherwise it's proposed: each signer here approves it on-chain now (paying for their approval), and the other signers approve from the link it prints, with `ethnym safe approve`",
  args: z.object({
    safe: z.string().describe('Safe name, address or id'),
    amount: z.string().describe('Decimal amount, or max for everything the Safe holds'),
    to: z.string().describe('Recipient: 0x address, ENS name, wallet label or contact name'),
  }),
  options: z.object({
    token: z.string().optional().describe('Token symbol or contract address (default: the native currency)'),
    chain: z.enum(chainNames).optional().describe('Network (default: your default chain)'),
    executor: z.string().optional().describe('Wallet that sends it and pays the fee (default: one of the signers, the selected wallet first). Proposing, it pays for deploying the Safe when needed'),
    speed: speedOption,
    message: messageOption,
    yes: z.boolean().optional().describe("Don't ask before signing and sending. Required without a terminal"),
    wait: waitOption,
    passwordFile: passwordFileOption,
  }),
  alias: { chain: 'c', yes: 'y', message: 'm' },
  output: safeSendOutput,
  run: explained(async ({ args, options }) => {
    const s = await findSafe(args.safe)
    const chain = await chainFrom(options.chain)
    const asset: Asset = options.token ? { kind: 'erc20', token: await findToken(chain, options.token) } : { kind: 'native' }
    const executor = options.executor ? (await resolveWallet(options.executor)).wallet : undefined
    const prepared = await prepareSafeSend({ safe: s, chain, to: args.to, asset, amount: args.amount, message: options.message, executor, speed: options.speed, ...(await signable(options.passwordFile)) })
    const threshold = prepared.state.threshold
    if (!options.yes) {
      if (!canPrompt()) throw new WalletError('TTY_REQUIRED', 'Sending needs confirmation', { hint: 'Pass --yes to send without a prompt.' })
      const lines = [`From the Safe ${s.name}`, ...prepared.description, ...(prepared.message ? [PUBLIC_MESSAGE] : []), ...safeSendReviewLines(prepared)]
      process.stderr.write(`\n${lines.join('\n')}\n\n`)
      if (!(await confirm(prepared.mode === 'execute' ? 'Sign and send?' : 'Approve it on-chain?'))) throw new WalletError('INVALID_INPUT', 'Cancelled')
    }
    const result = await executeSafeSend(prepared, { passwordFile: options.passwordFile }, { wait: options.wait })
    const common = {
      safe: s.address,
      safeTxHash: result.safeTxHash,
      deployed: result.deployed,
      threshold,
      chain,
      to: prepared.recipient.address,
      amount: asset.kind === 'erc20' ? formatUnits(prepared.value, asset.token.decimals) : formatUnits(prepared.value, 18),
      symbol: asset.kind === 'erc20' ? asset.token.symbol : chains[chain].nativeCurrency.symbol,
      message: prepared.message ?? null,
    }
    const name = await namer()
    const what = `${common.amount} ${common.symbol} from the Safe ${s.name} to ${name(common.to)} on ${chains[chain].name}${common.message ? ` with the message ${JSON.stringify(common.message)}` : ''}`
    if (result.mode === 'proposed') {
      const data: z.output<typeof safeSendOutput> = {
        ...common,
        mode: 'proposed' as const,
        hash: null,
        status: null,
        explorerUrl: null,
        signers: result.approvals.map((a) => a.signer),
        executor: null,
        approvals: result.approvals,
        approvedBy: result.approvedBy,
        share: result.share,
      }
      const approvers = result.approvals.map((a) => name(a.signer))
      return said(
        data,
        [
          `Proposed sending ${what}.${approvers.length ? ` ${andList(approvers)} approved it on-chain, paying for ${approvers.length === 1 ? 'that' : 'those'} approval${approvers.length === 1 ? '' : 's'}.` : ''}`,
          `Approved: ${result.approvedBy.length} of ${threshold}.`,
          stillNeeded(result.approvedBy.length, threshold, result.share),
        ].join('\n'),
      )
    }
    const data: z.output<typeof safeSendOutput> = {
      ...common,
      mode: 'executed' as const,
      hash: result.hash,
      status: result.status,
      explorerUrl: result.explorerUrl,
      signers: result.signers,
      executor: result.executor,
      approvals: [],
      approvedBy: result.signers,
      share: null,
    }
    const deployedToo = result.deployed ? ` It deployed the Safe on ${chains[chain].name} too.` : ''
    return said(
      data,
      `Sent ${what}, signed by ${andList(result.signers.map(name))}. ${result.executor ? name(result.executor) : 'A wallet here'} sent it and paid the fee.${deployedToo}\n${ranText(result.status, result.hash, result.explorerUrl)}`,
    )
  }),
})

const approvalOutput = z.object({
  mode: z.enum(['approve', 'execute']).describe('approve: approvals sent from here. execute: it had enough approvals with this device, and ran'),
  chain: z.string(),
  safe: z.string(),
  safeTxHash: z.string(),
  nonce: z.string(),
  approvals: z.array(approvalSentOutput).describe('Approve: the approval transactions sent from here'),
  approvedBy: z.array(z.string()).describe('Every signer who has approved, or (execute) whose signatures it ran with'),
  threshold: z.number(),
  share: shareOutput.nullable().describe('Approve: what to send the signers who still need to approve'),
  hash: z.string().nullable().describe('Execute: the transaction that ran it'),
  status: z.enum(['success', 'reverted']).nullable(),
  explorerUrl: z.string().nullable(),
  executor: z.string().nullable(),
})

/** Shows a prepared approval or execution, asks, sends it, and shapes the output. */
async function approveAndReport(
  prepared: PreparedApproval,
  { yes, wait, passwordFile, heading, what }: { yes?: boolean | undefined; wait: boolean; passwordFile?: string | undefined; heading: string; what: string },
): Promise<Said<z.output<typeof approvalOutput>>> {
  const { proposal } = prepared
  if (!yes) {
    if (!canPrompt()) throw new WalletError('TTY_REQUIRED', 'This needs confirmation', { hint: 'Pass --yes to go ahead without a prompt.' })
    const wallets = await loadWallets()
    const lines = [heading, ...proposal.description, ...approvalLines(proposal, wallets), ...approvalReviewLines(prepared)]
    process.stderr.write(`\n${lines.join('\n')}\n\n`)
    if (!(await confirm(prepared.mode === 'approve' ? 'Approve it on-chain?' : 'Sign and run it?'))) throw new WalletError('INVALID_INPUT', 'Cancelled')
  }
  const result = await executeApproval(prepared, { passwordFile }, { wait })
  const common = { chain: result.chain, safe: result.safe, safeTxHash: result.safeTxHash, nonce: proposal.tx.nonce.toString(), threshold: proposal.state.threshold }
  const name = await namer()
  if (result.mode === 'approve') {
    const data = { ...common, mode: 'approve' as const, approvals: result.approvals, approvedBy: result.approvedBy, share: result.share, hash: null, status: null, explorerUrl: null, executor: null }
    const approvers = result.approvals.map((a) => name(a.signer))
    return said(
      data,
      [
        `${andList(approvers)} approved ${what} on-chain, paying for ${approvers.length === 1 ? 'that' : 'those'} approval${approvers.length === 1 ? '' : 's'}.`,
        `Approved: ${result.approvedBy.length} of ${result.threshold}.`,
        stillNeeded(result.approvedBy.length, result.threshold, result.share),
      ].join('\n'),
    )
  }
  const data = {
    ...common,
    mode: 'execute' as const,
    approvals: [],
    approvedBy: result.signers,
    share: null,
    hash: result.hash,
    status: result.status,
    explorerUrl: result.explorerUrl,
    executor: result.executor,
  }
  return said(
    data,
    `Ran ${what} with the signatures of ${andList(result.signers.map(name))}. ${result.executor ? name(result.executor) : 'A wallet here'} sent it and paid the fee.\n${ranText(result.status, result.hash, result.explorerUrl)}`,
  )
}

const linkArg = z.string().describe('The link another signer sent: base:0x…, an explorer link to the approval, or its 0x transaction hash')

const approveOptions = {
  speed: speedOption,
  yes: z.boolean().optional().describe("Don't ask first. Required without a terminal"),
  wait: z.boolean().default(true).describe('Wait until each transaction is mined'),
  passwordFile: passwordFileOption,
}

safe.command('proposal', {
  description:
    "Read a proposed Safe transaction from a link another signer sent: what it does (read from the approval on-chain and checked against the approved hash), and who has approved. It's saved here for `ethnym safe pending`. Changes nothing on-chain",
  args: z.object({ link: linkArg }),
  output: proposalOutput,
  mcp: readOnly,
  run: explained(async ({ args }) => {
    const proposal = await readProposal(args.link)
    await rememberProposal({ chain: proposal.chain, safe: proposal.safe, tx: proposal.tx, approvals: [proposal.source!.txHash] })
    const share = shareLink(proposal.chain, proposal.source!.txHash)
    const name = await namer()
    return said(summarizeProposal(proposal, share), {
      text: proposalText(proposal, name),
      next: proposalNext(proposal.status, share.ref),
    })
  }),
})

/** A proposal for a person: whose, what it does, who approved, and its state. */
function proposalText(proposal: Proposal, name: (address: string) => string): string {
  const { threshold } = proposal.state
  return [
    `Proposed for the Safe ${name(proposal.safe)} on ${chains[proposal.chain].name}, as its transaction number ${proposal.tx.nonce}: ${STATUS_TEXT[proposal.status]}.`,
    ...proposal.description.map((l) => `  ${l}`),
    `Approved by ${proposal.approvedBy.length} of the ${threshold} needed${proposal.approvedBy.length ? `: ${andList(proposal.approvedBy.map(name))}` : ''}.`,
    ...(proposal.source?.from ? [`Proposed by ${name(proposal.source.from)}.`] : []),
  ].join('\n')
}

/** What a signer can do with a proposal in this state. */
function proposalNext(status: Proposal['status'], ref: string): Next[] {
  if (status === 'done') return []
  return [
    status === 'ready' ? { command: `safe execute ${ref}`, description: 'run it' } : { command: `safe approve ${ref}`, description: 'approve it with the signers here' },
    { command: `safe reject ${ref}`, description: 'propose an empty transaction in its place' },
  ]
}

safe.command('pending', {
  description: "Safe transactions proposed or opened on this device, with who has approved each, read from the chain. Ones whose nonce was used are left out unless --all",
  args: z.object({ safe: z.string().optional().describe('Only this Safe: name, address or id') }),
  options: z.object({
    chain: z.enum(chainNames).optional().describe('Only this network'),
    all: z.boolean().optional().describe('Include ones that ran or were replaced'),
  }),
  alias: { chain: 'c' },
  output: z.object({ proposals: z.array(proposalOutput.extend({ error: z.string().nullable() })) }),
  mcp: readOnly,
  run: explained(async ({ args, options }) => {
    const only = args.safe ? getAddress((await findSafe(args.safe)).address) : undefined
    const listed = await listProposals({ safe: only, chain: options.chain, all: options.all })
    const data = {
      proposals: listed.map((l) =>
        l.proposal
          ? { ...summarizeProposal(l.proposal, l.share), error: null }
          : {
              chain: l.record.chain,
              safe: l.record.safe,
              safeTxHash: l.record.safeTxHash,
              nonce: l.record.tx.nonce,
              status: null,
              statusText: null,
              description: [],
              approvedBy: [],
              threshold: null,
              owners: [],
              proposedBy: null,
              share: l.share,
              error: l.error,
            },
      ),
    }
    if (!listed.length) return said(data, `No Safe transactions are waiting${options.all ? '' : ' (`--all` also lists the ones that ran)'}.`)
    const name = await namer()
    const parts = listed.map((l) =>
      l.proposal
        ? `${proposalText(l.proposal, name)}${l.share ? `\n  Link: ${l.share.ref}` : ''}`
        : `A proposal for ${name(l.record.safe)} on ${l.record.chain}, number ${l.record.tx.nonce}, couldn't be read: ${l.error}${l.share ? `\n  Link: ${l.share.ref}` : ''}`,
    )
    return said(data, {
      text: parts.join('\n\n'),
      next: [{ command: 'safe approve <link>', description: 'approve one with the signers here' }],
    })
  }),
})

safe.command('approve', {
  description:
    "Approve a proposed Safe transaction from the link another signer sent. Each signer of the Safe on this device approves it on-chain and pays for their approval; the link to share is printed after. When that would complete the threshold, it runs the transaction instead",
  args: z.object({ link: linkArg }),
  options: z.object({
    executor: z.string().optional().describe('Wallet that sends it and pays the fee if it runs (default: a signer here, the selected wallet first)'),
    ...approveOptions,
  }),
  alias: { yes: 'y' },
  output: approvalOutput,
  run: explained(async ({ args, options }) => {
    const proposal = await readProposal(args.link)
    await rememberProposal({ chain: proposal.chain, safe: proposal.safe, tx: proposal.tx, approvals: [proposal.source!.txHash] })
    const executor = options.executor ? (await resolveWallet(options.executor)).wallet : undefined
    const prepared = await prepareApproval({ proposal, executor, speed: options.speed, ...(await signable(options.passwordFile)) })
    return approveAndReport(prepared, { ...options, heading: `Proposed for the Safe ${proposal.safe}`, what: `the Safe's transaction number ${proposal.tx.nonce}` })
  }),
})

safe.command('execute', {
  description: "Run a proposed Safe transaction that has enough approvals, from any wallet on this device (it pays the fee, and needn't be a signer). Signers here who haven't approved sign off-chain to make up the threshold",
  args: z.object({ link: linkArg }),
  options: z.object({
    wallet: z.string().optional().describe('Wallet that sends it and pays the fee (default: a signer here, the selected wallet first)'),
    ...approveOptions,
  }),
  alias: { yes: 'y' },
  output: approvalOutput,
  run: explained(async ({ args, options }) => {
    const proposal = await readProposal(args.link)
    await rememberProposal({ chain: proposal.chain, safe: proposal.safe, tx: proposal.tx, approvals: [proposal.source!.txHash] })
    const executor = options.wallet ? (await resolveWallet(options.wallet)).wallet : undefined
    const prepared = await prepareApproval({ proposal, executor, speed: options.speed, executeOnly: true, ...(await signable(options.passwordFile)) })
    return approveAndReport(prepared, { ...options, heading: `Run a transaction of the Safe ${proposal.safe}`, what: `the Safe's transaction number ${proposal.tx.nonce}` })
  }),
})

safe.command('reject', {
  description:
    "Reject a proposed Safe transaction, as Safe{Wallet} does: propose an empty transaction at the same nonce. Once that runs, the nonce is used and the proposal can never run. It needs the threshold too: signers here approve it on-chain (or run it, with enough of them), and the others approve from the link it prints",
  args: z.object({ link: linkArg }),
  options: z.object({
    executor: z.string().optional().describe('Wallet that sends it and pays the fee if it runs (default: a signer here, the selected wallet first)'),
    ...approveOptions,
  }),
  alias: { yes: 'y' },
  output: approvalOutput,
  run: explained(async ({ args, options }) => {
    const proposal = await readProposal(args.link)
    if (proposal.status === 'done') throw new WalletError('SAFE_NONCE_USED', `Nonce ${proposal.tx.nonce} of the Safe was already used: there's nothing to reject`)
    const rejection = await rejectionFor(proposal)
    const executor = options.executor ? (await resolveWallet(options.executor)).wallet : undefined
    const prepared = await prepareApproval({ proposal: rejection, executor, speed: options.speed, ...(await signable(options.passwordFile)) })
    return approveAndReport(prepared, {
      ...options,
      heading: `Reject ${proposal.safeTxHash} (nonce ${proposal.tx.nonce}) of the Safe ${proposal.safe}`,
      what: `the rejection of transaction number ${proposal.tx.nonce} (an empty transaction in its place; once it runs, the proposal never can)`,
    })
  }),
})

safe.command('remove', {
  description: 'Forget a Safe on this device. Nothing changes on-chain; a Safe created here can be added back with the same signers, threshold and salt nonce',
  args: z.object({ safe: z.string().describe('Safe name, address or id') }),
  options: z.object({ yes: z.boolean().optional().describe("Don't ask first. Required without a terminal") }),
  alias: { yes: 'y' },
  output: safeSummary,
  run: explained(async ({ args, options }) => {
    const s = await findSafe(args.safe)
    const reserved = Object.entries(s.networks).filter(([, n]) => n.status === 'counterfactual').map(([c]) => c)
    if (reserved.length && s.setup && canPrompt() && !options.yes) {
      const { setup } = s
      process.stderr.write(
        `\n${s.name} isn't deployed on ${reserved.join(', ')} yet. To move funds sent there later, create it again with the same signers in the same order, ${thresholdLabel(setup.threshold, setup.owners.length)}, and salt nonce ${setup.saltNonce}:\n${setup.owners.map((o) => `  ${o}`).join('\n')}\n\n`,
      )
    }
    await confirmOrYes(`Forget ${s.name} (${getAddress(s.address)})?`, options.yes)
    const removed = summarizeSafe(await removeSafe(s.id))
    const again = s.setup
      ? ` To add it back, create it again with the same signers in the same order, ${thresholdLabel(s.setup.threshold, s.setup.owners.length)}, and salt nonce ${s.setup.saltNonce}.`
      : ' `ethnym safe import` adds it back by address.'
    return said(removed, `Forgot the Safe ${s.name} (${getAddress(s.address)}) on this device. Nothing changed on-chain, and its funds stay where they are.${again}`)
  }),
})
