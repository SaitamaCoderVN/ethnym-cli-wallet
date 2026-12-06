import { readFile } from 'node:fs/promises'
import { Cli, z } from 'incur'
import { formatGwei, formatUnits, type Hex, parseGwei } from 'viem'
import { walletLabel } from '@/lib/wallet-meta'
import { sentTransactions } from '../lib/transactions'
import { pendingTransactions } from '../lib/pending'
import { prepareCancel, prepareSpeedUp } from '../lib/replace'
import { findToken } from '../lib/assets'
import { chainList, chains } from '../lib/chains'
import { addContact, removeContact, searchContacts } from '../lib/contacts'
import { WalletError } from '../lib/errors'
import { readInput } from '../lib/input'
import { canPrompt, confirm } from '../lib/prompt'
import {
  type Asset,
  broadcast,
  executeSend,
  explorerUrl,
  type OfflineFees,
  type PreparedSend,
  type SendResult,
  parseRawTransaction,
  prepareMessage,
  prepareRawSend,
  prepareSend,
} from '../lib/send'
import { MESSAGE_MAX_BYTES, PUBLIC_MESSAGE } from '../lib/message'
import { resolveWallet } from '../lib/wallets'
import { agentSigned, clockTime, columns, count, explained, fromNow, type Next, named, outcome, said, shellWord } from './explain'
import { chainFrom, chainOption, messageOption, ownerAddress, passwordFileOption, rpcOption, speedOption, waitOption } from './shared'

const readOnly = { annotations: { readOnlyHint: true } } as const


const sendOptions = {
  wallet: z.string().optional().describe('Wallet to send from: label, address or id (default: the selected wallet)'),
  chain: chainOption,
  rpc: rpcOption,
  speed: speedOption,
  yes: z.boolean().optional().describe("Don't ask before sending. Required without a terminal"),
  wait: waitOption,
  passwordFile: passwordFileOption,
  gasStation: z
    .boolean()
    .optional()
    .describe('The gas station sends it and pays the fee (`ethnym settings gas-station`). The wallet must delegate to Calibur or Ambire on the chain, and needs no ETH for gas'),
  nonce: z.number().optional().describe("Offline mode: the account's nonce, the number of transactions it has sent. Give all four of --nonce, --gas, --max-fee and --priority-fee"),
  gas: z.string().optional().describe('Offline mode: the gas limit, e.g. 21000 to send ETH'),
  maxFee: z.string().optional().describe('Offline mode: the most to pay per gas, in gwei'),
  priorityFee: z.string().optional().describe('Offline mode: the tip per gas, in gwei'),
  replace: z
    .string()
    .optional()
    .describe(
      'Send this in place of a pending transaction, given by its hash: it takes that one\'s nonce, with a fee at least 10% higher, and only one of the two can be mined',
    ),
}

const sendOutput = z.object({
  hash: z.string(),
  status: z.enum(['success', 'reverted']).nullable().describe('null when not waited for, or not broadcast'),
  broadcast: z.boolean().describe('false in offline mode: broadcast signedTransaction with `ethnym broadcast`'),
  signedTransaction: z.string(),
  explorerUrl: z.string().nullable(),
  signedWith: z.enum(['agent', 'password']),
  from: z.string(),
  to: z.string().describe('Recipient address (full)'),
  ensName: z.string().nullable(),
  chain: z.string(),
  amount: z.string().describe('Decimal amount sent, or the token id for an NFT'),
  symbol: z.string(),
  message: z.string().nullable().describe('The message sent with it, or null'),
  gasStation: z.string().nullable().describe('The gas station that sent it and paid the fee, or null'),
  replaces: z.string().nullable().describe('The pending transaction it was sent in place of (--replace), or null'),
  replacedBy: z.string().nullable().describe('Another transaction with its nonce, mined instead of it while waiting, or null'),
})

const sendOptionsSchema = z.object(sendOptions)
type SendOptions = z.infer<typeof sendOptionsSchema>

function offlineFees(options: SendOptions): OfflineFees | undefined {
  const { nonce, gas, maxFee, priorityFee } = options
  if (nonce === undefined && gas === undefined && maxFee === undefined && priorityFee === undefined) return undefined
  if (nonce === undefined || gas === undefined || maxFee === undefined || priorityFee === undefined) {
    throw new WalletError('INVALID_INPUT', 'Offline signing needs all of --nonce, --gas, --max-fee and --priority-fee')
  }
  try {
    return { nonce, gas: BigInt(gas), maxFeePerGas: parseGwei(maxFee), maxPriorityFeePerGas: parseGwei(priorityFee) }
  } catch {
    throw new WalletError('INVALID_INPUT', '--gas is an integer; --max-fee and --priority-fee are gwei amounts')
  }
}

/**
 * Shows what's about to be signed and asks, at a terminal. Without one, --yes
 * is required: an agent's approval is the MCP client's, or the agent dialog's.
 */
async function confirmSend(prepared: PreparedSend, yes: boolean | undefined): Promise<void> {
  if (yes) return
  if (!canPrompt()) {
    throw new WalletError('TTY_REQUIRED', 'Sending needs confirmation', { hint: 'Pass --yes to send without a prompt.' })
  }
  const from = `From: ${walletLabel(prepared.wallet)}  ${prepared.wallet.address}`
  const to = prepared.recipient.ensName ?? prepared.recipient.walletLabel
  const lines = [from, ...prepared.description, ...(to ? [`(${to} is ${prepared.recipient.address})`] : []), ...(prepared.message ? [PUBLIC_MESSAGE] : [])]
  process.stderr.write(`\n${lines.join('\n')}\n\n`)
  if (!(await confirm(prepared.network ? 'Sign and send?' : 'Sign (offline, not sent)?'))) {
    throw new WalletError('INVALID_INPUT', 'Cancelled')
  }
}

async function send(asset: Asset | 'message', to: string, amount: string | undefined, options: SendOptions & { message?: string | undefined }) {
  const { wallet } = await resolveWallet(options.wallet)
  const chain = await chainFrom(options.chain)
  const common = { wallet, chain, rpcUrl: options.rpc, to, speed: options.speed, offline: offlineFees(options), gasStation: options.gasStation, replace: options.replace }
  const prepared =
    asset === 'message' ? await prepareMessage({ ...common, message: options.message ?? '' }) : await prepareSend({ ...common, asset, amount, message: options.message })
  await confirmSend(prepared, options.yes)
  const result = await executeSend(prepared, { passwordFile: options.passwordFile }, { wait: options.wait })
  const sent = prepared.asset
  const shown =
    sent.kind === 'native'
      ? { amount: formatUnits(prepared.value, 18), symbol: chains[chain].nativeCurrency.symbol }
      : sent.kind === 'erc20'
        ? { amount: formatUnits(prepared.value, sent.token.decimals), symbol: sent.token.symbol }
        : { amount: sent.tokenId.toString(), symbol: 'NFT' }
  const data = {
    ...result,
    from: wallet.address,
    to: prepared.recipient.address,
    ensName: prepared.recipient.ensName,
    chain,
    ...shown,
    message: prepared.message ?? null,
    gasStation: prepared.sponsorship?.gasStation.address ?? null,
    replaces: prepared.replaces?.hash ?? null,
  }
  const label = walletLabel(wallet)
  const what =
    asset === 'message'
      ? `the message ${JSON.stringify(data.message)}`
      : `${sent.kind === 'erc721' ? `the NFT with token id ${shown.amount}` : `${shown.amount} ${shown.symbol}`}${data.message ? ` with the message ${JSON.stringify(data.message)}` : ''}`
  const recipient = named(data.to, prepared.recipient.ensName ?? prepared.recipient.walletLabel)
  const verb = result.broadcast ? 'Sent' : 'Signed'
  const station = data.gasStation ? ` The gas station ${data.gasStation} sent it and paid the network fee.` : ''
  const instead = data.replaces ? ` It takes the place of ${data.replaces}, which can no longer be mined if this one is.` : ''
  return said(
    data,
    `${verb} ${what} from ${label} to ${recipient} on ${chains[chain].name}.${station}${instead}${agentSigned(result.signedWith, label)}\n${outcome(data)}`,
  )
}

const replaceOptions = z.object({
  wallet: z.string().optional().describe('Without a hash: the wallet whose pending transaction it is (default: the selected wallet)'),
  chain: z
    .enum(Object.keys(chains) as [keyof typeof chains, ...(keyof typeof chains)[]])
    .optional()
    .describe('Chain to look the hash up on, for one sent from elsewhere (default: where it was sent, else your default chain)'),
  rpc: rpcOption,
  speed: z
    .enum(['slow', 'normal', 'fast'])
    .default('fast')
    .describe("Network fee: 0.9×, 1× or 1.1× the network's going rate, and always at least 10% more than the pending one pays"),
  maxFee: z.string().optional().describe('The most to pay per gas, in gwei, instead of --speed'),
  priorityFee: z.string().optional().describe('The tip per gas, in gwei, instead of --speed'),
  yes: z.boolean().optional().describe("Don't ask before sending. Required without a terminal"),
  wait: waitOption,
  passwordFile: passwordFileOption,
})
type ReplaceOptions = z.infer<typeof replaceOptions>

const replaceOutput = z.object({
  hash: z.string(),
  replaces: z.string().describe('The pending transaction it takes the place of'),
  nonce: z.number(),
  status: z.enum(['success', 'reverted']).nullable().describe('null when not waited for, or replaced'),
  replacedBy: z.string().nullable().describe('Another transaction with its nonce, mined instead of it while waiting (the one it replaced, if that was mined first), or null'),
  broadcast: z.boolean(),
  signedTransaction: z.string(),
  explorerUrl: z.string().nullable(),
  signedWith: z.enum(['agent', 'password']),
  from: z.string(),
  chain: z.string(),
  maxFee: z.string().describe('Max fee per gas, in gwei'),
  priorityFee: z.string().describe('Tip per gas, in gwei'),
})

/** The pending transaction to replace: the one given, or the wallet's only one. */
async function pendingHash(hash: string | undefined, options: ReplaceOptions): Promise<string> {
  if (hash) return hash
  const { wallet } = await resolveWallet(options.wallet)
  const list = await pendingTransactions({ wallet: wallet.address, chain: options.chain, rpcUrl: options.rpc })
  if (list.length === 1) return list[0]!.latest.hash
  if (!list.length) {
    throw new WalletError('NOT_FOUND', `Nothing sent from ${walletLabel(wallet)} with ethnym is pending`, { hint: 'For one sent from elsewhere, pass its hash (and --chain).' })
  }
  throw new WalletError('INVALID_INPUT', `${walletLabel(wallet)} has ${list.length} pending transactions: pass the hash of one. ${list.map((p) => `${p.latest.hash} (nonce ${p.nonce} on ${p.chain}): ${p.latest.text}`).join('; ')}`, {
    hint: 'The one with the lowest nonce holds up the others.',
  })
}

function replaceFees(options: ReplaceOptions) {
  try {
    return {
      ...(options.maxFee !== undefined ? { maxFeePerGas: parseGwei(options.maxFee) } : {}),
      ...(options.priorityFee !== undefined ? { maxPriorityFeePerGas: parseGwei(options.priorityFee) } : {}),
    }
  } catch {
    throw new WalletError('INVALID_INPUT', '--max-fee and --priority-fee are gwei amounts, like 25 or 1.5')
  }
}

async function replace(kind: 'speed-up' | 'cancel', hash: string | undefined, options: ReplaceOptions) {
  const input = { hash: await pendingHash(hash, options), chain: options.chain, rpcUrl: options.rpc, speed: options.speed, ...replaceFees(options) }
  const prepared = kind === 'speed-up' ? await prepareSpeedUp(input) : await prepareCancel(input)
  await confirmSend(prepared, options.yes)
  const result: SendResult = await executeSend(prepared, { passwordFile: options.passwordFile }, { wait: options.wait })
  const data = {
    ...result,
    replaces: prepared.replaces!.hash,
    nonce: prepared.transaction.nonce,
    from: prepared.wallet.address,
    chain: prepared.chain,
    maxFee: formatGwei(prepared.transaction.maxFeePerGas ?? 0n),
    priorityFee: formatGwei(prepared.transaction.maxPriorityFeePerGas ?? 0n),
  }
  const label = walletLabel(prepared.wallet)
  const fee = `up to ${data.maxFee} gwei per gas, with a ${data.priorityFee} gwei tip`
  const did =
    kind === 'speed-up'
      ? `Sent ${data.replaces} from ${label} again, with its nonce (${data.nonce}) and a higher fee: ${fee}.`
      : `Sent 0 ${chains[prepared.chain].nativeCurrency.symbol} from ${label} to itself in place of ${data.replaces}, with its nonce (${data.nonce}) and a higher fee (${fee}), so the original can't be mined.`
  const late = data.replacedBy === data.replaces ? `\nToo late: the original was mined first, so it went through as it was.` : ''
  return said(data, `${did}${agentSigned(result.signedWith, label)}${late}\n${outcome(data, { replacing: true })}`)
}

const chainNameOf = (id: number) => chainList.find((c) => c.id === id)?.name ?? `chain ${id}`

/** How many of the history a person sees; --json lists every one. */
const SHOWN = 20

type TransactionsData = {
  pending: { hash: string; chain: string; nonce: number; what: string; sent: string; checked: boolean; explorerUrl: string | null }[]
  transactions: { chain: string; to: string; ensName: string | null; amount: string; message: string | null; time: string; hash: string; explorerUrl: string | null }[]
}

/** Lines of columns, each with its link on the line below. */
const withLinks = (rows: string[][], links: string[]) =>
  columns(rows)
    .split('\n')
    .flatMap((line, i) => [line, `      ${links[i]}`])
    .join('\n')

/** The pending transactions, then the history, as a person reads them: each on a line, with its link below. */
function transactionsText({ pending, transactions }: TransactionsData, who: string, where: string): { text: string; next: Next[] } {
  const parts: string[] = []
  if (pending.length) {
    const rows = pending.map((p) => [`${p.chain}, nonce ${p.nonce}`, p.what, `sent ${fromNow(p.sent)}`, p.checked ? '' : "(couldn't ask the network: it may be mined already)"])
    parts.push(`Waiting to be mined${where}, from ${who}:\n${withLinks(rows, pending.map((p) => p.explorerUrl ?? p.hash))}`)
  }
  if (transactions.length) {
    const shown = transactions.slice(0, SHOWN)
    const rows = shown.map((t) => [clockTime(t.time), t.chain, t.amount, `to ${named(t.to, t.ensName)}`, t.message ? JSON.stringify(t.message) : ''])
    const more = transactions.length > shown.length ? `\n…and ${count(transactions.length - shown.length, 'older one')}: \`ethnym transactions --json\` lists them all.` : ''
    parts.push(`Sent from ${who} with ethnym${where}, newest first:\n${withLinks(rows, shown.map((t) => t.explorerUrl ?? t.hash))}${more}`)
  }
  if (!parts.length) parts.push(`Nothing has been sent from ${who} with ethnym${where} yet.`)
  return {
    text: parts.join('\n\n'),
    next: pending.length
      ? [
          { command: 'speed-up <hash>', description: 'pay more, to have a pending one mined sooner' },
          { command: 'cancel <hash>', description: "send nothing in its place, so it can't be mined" },
        ]
      : [],
  }
}

export function registerSendCommands(cli: Cli.Cli) {
  cli.command('send', {
    description:
      'Send the native currency or a token. The recipient can be an address, an ENS name, a wallet label or a contact name',
    args: z.object({
      amount: z.string().describe('Decimal amount, e.g. 0.05, or max (for ETH, leaves the network fee)'),
      to: z.string().describe('Recipient: 0x address, ENS name, wallet label or contact name'),
    }),
    options: z.object({ token: z.string().optional().describe('Token symbol or contract address (default: the native currency)'), message: messageOption, ...sendOptions }),
    alias: { chain: 'c', yes: 'y', message: 'm' },
    output: sendOutput,
    examples: [
      { args: { amount: '0.01', to: 'vitalik.eth' }, description: 'Send ETH on your default chain' },
      { args: { amount: '25', to: 'alice' }, options: { token: 'USDC', chain: 'base' }, description: 'Send USDC to a contact on Base' },
      { args: { amount: '0.01', to: 'alice' }, options: { message: 'gm' }, description: 'Send ETH with a message' },
      { args: { amount: '0.02', to: 'alice' }, options: { replace: '0x5c50…' }, description: 'Send 0.02 instead of a pending send' },
    ],
    run: explained(async ({ args, options }) => {
      const chain = await chainFrom(options.chain)
      const asset: Asset = options.token ? { kind: 'erc20', token: await findToken(chain, options.token) } : { kind: 'native' }
      return send(asset, args.to, args.amount, options)
    }),
  })

  cli.command('message', {
    description:
      "Send a message: a transaction of 0 ETH (the native currency) whose data is the text, so it costs only the network fee. Anyone can read it on-chain, for good. It can't go to a contract. To send ETH with a message, use `ethnym send --message`",
    args: z.object({
      to: z.string().describe('Recipient: 0x address, ENS name, wallet label or contact name'),
      text: z.string().describe(`The message: text, up to ${MESSAGE_MAX_BYTES} bytes`),
    }),
    options: sendOptionsSchema,
    alias: { chain: 'c', yes: 'y' },
    output: sendOutput,
    examples: [{ args: { to: 'alice', text: 'gm' }, description: 'Send alice a message on your default chain' }],
    run: explained(async ({ args, options }) => send('message', args.to, undefined, { ...options, message: args.text })),
  })

  cli.command('speed-up', {
    description:
      "Speed up a pending transaction: send it again with its nonce and a higher fee, so it's mined sooner. Without a hash, the wallet's pending transaction, if it has one",
    args: z.object({ hash: z.string().optional().describe('The pending transaction (default: the only one pending from the wallet)') }),
    options: replaceOptions,
    alias: { chain: 'c', yes: 'y' },
    output: replaceOutput,
    examples: [
      { description: "Speed up the selected wallet's pending transaction" },
      { args: { hash: '0x5c50…' }, options: { maxFee: '40', priorityFee: '2' }, description: 'Pay up to 40 gwei per gas, with a 2 gwei tip' },
    ],
    run: explained(async ({ args, options }) => replace('speed-up', args.hash, options)),
  })

  cli.command('cancel', {
    description:
      "Cancel a pending transaction: send 0 ETH to yourself in its place, with its nonce and a higher fee, so it can't be mined. It works only until the pending one is mined",
    args: z.object({ hash: z.string().optional().describe('The pending transaction (default: the only one pending from the wallet)') }),
    options: replaceOptions,
    alias: { chain: 'c', yes: 'y' },
    output: replaceOutput,
    examples: [{ description: "Cancel the selected wallet's pending transaction" }],
    run: explained(async ({ args, options }) => replace('cancel', args.hash, options)),
  })

  cli.command('send-nft', {
    description: 'Send an ERC-721 NFT (safeTransferFrom), after checking this wallet owns it',
    args: z.object({
      collection: z.string().describe('Collection contract address'),
      tokenId: z.string().describe('Token id'),
      to: z.string().describe('Recipient: 0x address, ENS name, wallet label or contact name'),
    }),
    options: sendOptionsSchema,
    alias: { chain: 'c', yes: 'y' },
    output: sendOutput,
    run: explained(async ({ args, options }) => {
      if (!/^0x[0-9a-fA-F]{40}$/.test(args.collection.trim())) throw new WalletError('INVALID_INPUT', 'The collection must be a 0x address')
      if (!/^\d+$/.test(args.tokenId.trim())) throw new WalletError('INVALID_INPUT', 'The token id must be a whole number')
      const asset: Asset = { kind: 'erc721', contract: args.collection.trim() as `0x${string}`, tokenId: BigInt(args.tokenId.trim()) }
      return send(asset, args.to, undefined, options)
    }),
  })

  cli.command('sign-tx', {
    description:
      "Sign and send a raw transaction given as JSON (the web wallet's Sign form): to, chainId, and optionally value, data, gas, maxFeePerGas, maxPriorityFeePerGas, nonce",
    args: z.object({ file: z.string().optional().describe('JSON file (or pipe it with --stdin)') }),
    options: z.object({
      wallet: sendOptions.wallet,
      rpc: rpcOption,
      stdin: z.boolean().optional().describe('Read the JSON from stdin'),
      yes: sendOptions.yes,
      wait: sendOptions.wait,
      passwordFile: passwordFileOption,
    }),
    alias: { yes: 'y' },
    output: sendOutput.omit({ amount: true, symbol: true, message: true, gasStation: true, replaces: true }),
    run: explained(async ({ args, options }) => {
      const json = args.file
        ? await readFile(args.file, 'utf8').catch(() => {
            throw new WalletError('INVALID_INPUT', `Can't read ${args.file}`)
          })
        : await readInput({ stdin: options.stdin, label: 'Transaction JSON: ', mask: false, hint: 'Pass a file, or pipe the JSON with --stdin.' })
      const { wallet } = await resolveWallet(options.wallet)
      const prepared = await prepareRawSend(wallet, parseRawTransaction(json), options.rpc)
      await confirmSend(prepared, options.yes)
      // Like the web wallet, raw transactions aren't kept in the transaction history.
      const result = await executeSend(prepared, { passwordFile: options.passwordFile }, { wait: options.wait, record: false })
      const data = { ...result, from: wallet.address, to: prepared.recipient.address, ensName: prepared.recipient.ensName, chain: prepared.chain }
      const label = walletLabel(wallet)
      return said(
        data,
        `${result.broadcast ? 'Signed and sent' : 'Signed'} the transaction from ${label} to ${named(data.to, data.ensName)} on ${chains[prepared.chain].name}.${agentSigned(result.signedWith, label)} Like the web wallet, ethnym keeps raw transactions out of \`ethnym transactions\`: keep the hash.\n${outcome(data)}`,
      )
    }),
  })

  cli.command('broadcast', {
    description: 'Broadcast a signed transaction, such as one signed in offline mode, and wait for it to be mined',
    args: z.object({ signedTransaction: z.string().describe('0x-prefixed signed transaction') }),
    options: z.object({ rpc: rpcOption, wait: sendOptions.wait }),
    output: z.object({
      hash: z.string(),
      from: z.string(),
      chainId: z.number(),
      status: z.enum(['success', 'reverted']).nullable(),
      explorerUrl: z.string().nullable(),
    }),
    run: explained(async ({ args, options }) => {
      const sent = await broadcast(args.signedTransaction.trim() as Hex, { rpcUrl: options.rpc, wait: options.wait })
      const chain = chainList.find((c) => c.id === sent.chainId)?.name ?? `chain ${sent.chainId}`
      return said(sent, `Broadcast the transaction from ${sent.from} on ${chain}.\n${outcome({ ...sent, broadcast: true, replacedBy: null })}`)
    }),
  })

  cli.command('transactions', {
    description:
      'List transactions sent from a wallet with ethnym, newest first: the pending ones (not mined yet, checked with the network), then the history. Everything else done with ethnym is in the logs: `ethnym logs`',
    args: z.object({ target: z.string().optional().describe('Wallet label or address (default: the selected wallet)') }),
    options: z.object({ chain: chainOption.describe('Only this chain (default: every chain)') }),
    mcp: readOnly,
    output: z.object({
      address: z.string(),
      pending: z
        .array(
          z.object({
            hash: z.string().describe('The last one sent with its nonce: what speed-up and cancel replace'),
            chain: z.string(),
            nonce: z.number(),
            what: z.string().describe('What it does, e.g. "0.1 ETH from Main to 0x…"'),
            sent: z.string().describe('ISO time it was first sent'),
            sentWith: z.array(z.string()).describe('Every transaction sent with its nonce, first to last: the first, then what replaced it'),
            checked: z.boolean().describe("false when the network couldn't be asked: it may be mined already"),
            explorerUrl: z.string().nullable(),
          }),
        )
        .describe('Sent and not mined yet, newest first. Speed one up with `ethnym speed-up`, or cancel it with `ethnym cancel`'),
      transactions: z.array(
        z.object({
          hash: z.string(),
          chain: z.string(),
          to: z.string(),
          ensName: z.string().nullable(),
          type: z.enum(['native', 'erc20', 'erc721', 'raw']),
          amount: z.string().describe('"0.5 ETH", "25 USDC" or "Token ID: 7"'),
          message: z.string().nullable().describe('The message sent with it, or null'),
          time: z.string().describe('ISO time it was confirmed'),
          explorerUrl: z.string().nullable(),
        }),
      ),
    }),
    run: explained(async ({ args, options }) => {
      const owner = await ownerAddress(args.target, 'ethereum')
      // Checking the pending ones first moves those mined since into the history.
      const pending = await pendingTransactions({ wallet: owner.address, chain: options.chain })
      const records = await sentTransactions(owner.address, options.chain ? chains[options.chain].id : undefined)
      const data = {
        address: owner.address,
        pending: pending.map((p) => ({
          hash: p.latest.hash,
          chain: chains[p.chain].name,
          nonce: p.nonce,
          what: p.latest.text,
          sent: new Date(p.sent[0]!.sentAt).toISOString(),
          sentWith: p.sent.map((e) => e.hash),
          checked: p.checked,
          explorerUrl: explorerUrl(p.chainId, p.latest.hash),
        })),
        transactions: records.map((r) => {
          const chain = chainList.find((c) => c.id === r.chainId)
          return {
            hash: r.txHash,
            chain: chain?.name ?? `chain ${r.chainId}`,
            to: r.to,
            ensName: r.ensName ?? null,
            type: r.type,
            amount:
              r.type === 'erc721'
                ? `Token ID: ${r.nftId}`
                : r.type === 'erc20'
                  ? `${formatUnits(BigInt(r.tokenValue ?? '0'), r.tokenDecimals ?? 18)} ${r.tokenSymbol ?? ''}`.trim()
                  : `${formatUnits(BigInt(r.nativeValue ?? '0'), 18)} ${chain?.nativeCurrency.symbol ?? 'ETH'}`,
            message: r.message ?? null,
            time: new Date(r.timestamp).toISOString(),
            explorerUrl: explorerUrl(r.chainId, r.txHash),
          }
        }),
      }
      return said(data, transactionsText(data, named(owner.address, owner.walletLabel), options.chain ? ` on ${chains[options.chain].name}` : ''))
    }),
  })

  const contacts = Cli.create('contacts', { description: 'The address book. Contact names work wherever a recipient goes' })
  const contactSchema = z.object({
    id: z.string(),
    name: z.string(),
    address: z.string(),
    chain: z.number().nullable().describe('Chain id, or null for any chain'),
    metadata: z.object({ tags: z.array(z.string()), version: z.string(), note: z.string() }),
  })

  contacts.command('list', {
    description: 'List contacts, optionally matching a search of names, addresses, tags and notes',
    args: z.object({ search: z.string().optional().describe('Only contacts whose name, address, tags or note contain this') }),
    mcp: readOnly,
    output: z.object({ contacts: z.array(contactSchema) }),
    run: explained(async ({ args }) => {
      const found = await searchContacts(args.search)
      const matching = args.search ? ` matching ${JSON.stringify(args.search)}` : ''
      if (!found.length) {
        return said({ contacts: found }, {
          text: `No contacts${matching}.`,
          next: [{ command: 'contacts add <name> <address>', description: 'add one, then send to it by name' }],
        })
      }
      const rows = found.map((c) => [c.name, c.address, c.chain === null ? 'any chain' : chainNameOf(c.chain), [c.metadata.tags.join(', '), c.metadata.note].filter(Boolean).join(' · ')])
      return said({ contacts: found }, `${count(found.length, 'contact')}${matching}. Send to one by its name:\n${columns(rows)}`)
    }),
  })

  contacts.command('add', {
    description: 'Add a contact. An ENS name is resolved now, so the contact keeps its address',
    args: z.object({ name: z.string().describe('The name to send to it by, e.g. alice'), address: z.string().describe('0x address or ENS name') }),
    options: z.object({
      chain: z.number().optional().describe('Chain id the address is for (default: any chain)'),
      tags: z.string().optional().describe('Comma-separated tags'),
      note: z.string().optional().describe('A note to keep with it'),
    }),
    output: contactSchema,
    run: explained(async ({ args, options }) => {
      const c = await addContact({ name: args.name, address: args.address, chain: options.chain ?? null, tags: options.tags?.split(','), note: options.note })
      const resolved = c.address.toLowerCase() === args.address.trim().toLowerCase() ? '' : `, where ${args.address} points now (the contact keeps this address, even if the name moves)`
      const where = c.chain === null ? 'on any chain' : `on ${chainNameOf(c.chain)}`
      return said(c, {
        text: `Added the contact ${c.name}: ${c.address}${resolved}, ${where}. Its name works wherever a recipient goes.`,
        next: [{ command: `send <amount> ${shellWord(c.name)}`, description: 'send to it by name' }],
      })
    }),
  })

  contacts.command('remove', {
    description: 'Remove a contact',
    args: z.object({ contact: z.string().describe('Name, address or id') }),
    output: contactSchema,
    run: explained(async ({ args }) => {
      const c = await removeContact(args.contact)
      return said(c, `Removed the contact ${c.name} (${c.address}). Its name no longer works as a recipient.`)
    }),
  })

  cli.command(contacts)
}
