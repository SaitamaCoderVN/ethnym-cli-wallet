import { Cli, z } from 'incur'
import { chainList, chainNames, paidRpcUrl } from '../lib/chains'
import { WalletError } from '../lib/errors'
import { canPrompt, confirm } from '../lib/prompt'
import { checkCredits, newKey, requireRpcAccount, rpcAccount, signIn, signOut, summarize } from '../lib/rpc-account'
import { executePayment, PAY_CHAIN_NAMES, PAY_WAIT_TEXT, type PreparedPayment, preparePayment } from '../lib/rpc-pay'
import { creditsSeen, freeAllowances, keyHashOf } from '../lib/rpc-usage'
import { activeRpcFor, addRpc, loadSettings, removeRpc, resetRpc, selectRpc } from '../lib/settings-store'
import { resolveWallet } from '../lib/wallets'
import { settingsOutput, showSettings } from './settings-show'
import { chainFrom, chainOption, passwordFileOption, rpcOption, speedOption, waitOption } from './shared'
import { agentSigned, clockTime, columns, count, fromNow, named, outcome } from '../lib/explain'
import { explained, said, WHILE_WAITING } from './explain'
import { walletLabel } from '@/lib/wallet-meta'
import { chains } from '../lib/chains'

type Account = Awaited<ReturnType<typeof summarize>>
const credits = (n: number) => `${n.toLocaleString('en-US')} ${n === 1 ? 'credit' : 'credits'}`
const chainNameOf = (id: number) => chainList.find((c) => c.id === id)?.name ?? `chain ${id}`

/** The signed-in account in a sentence. */
function accountText(a: Account): string {
  const seen = a.credits ? `It had ${credits(a.credits.remaining)} ${fromNow(a.credits.asOf)}.` : '`ethnym rpc credits` asks how many credits it has.'
  return `Signed in to zxstim-rpc with the account of ${named(a.address, a.wallet)}, using API key number ${a.keyIndex} on this device. ${seen}`
}

const readOnly = { annotations: { readOnlyHint: true } } as const
const rpcEntry = z.object({ id: z.string(), name: z.string().optional(), url: z.string(), chainId: z.number() })

const creditsOutput = z
  .object({
    remaining: z.number().describe('Credits left: 1 credit is one JSON-RPC call ($1 buys 10,000)'),
    asOf: z.string().describe('When that was true (ISO)'),
  })
  .describe("The account's credits")

const accountOutput = z.object({
  address: z.string().describe('The wallet that signed in (full address)'),
  wallet: z.string().nullable().describe("That wallet's label, or null when it's no longer saved here"),
  accountId: z.string().describe("The account's id on zxstim-rpc"),
  keyHash: z.string().describe("keccak256 of this device's API key: how zxstim-rpc knows it (`ethnym rpc key` shows the key)"),
  keyIndex: z.number().describe('Which of the account\'s keys it is: 0, 1, … (`ethnym rpc new-key` moves on)'),
  signedInAt: z.string(),
  credits: creditsOutput.nullable().describe('The credits the last paid answer or balance read gave, or null (`ethnym rpc credits` asks)'),
})

const signInOptions = z.object({
  wallet: z.string().optional().describe('The wallet whose account it is: label, address or id (default: the selected wallet)'),
  passwordFile: passwordFileOption,
})

/** Shows a payment and asks, at a terminal. Without one, --yes is required. */
async function confirmPayment(prepared: PreparedPayment, yes: boolean | undefined): Promise<void> {
  if (yes) return
  if (!canPrompt()) throw new WalletError('TTY_REQUIRED', 'Paying needs confirmation', { hint: 'Pass --yes to pay without a prompt.' })
  process.stderr.write(`\n${prepared.lines.join('\n')}\n\n`)
  if (!(await confirm('Sign and send?'))) throw new WalletError('INVALID_INPUT', 'Cancelled')
}

/** The `ethnym rpc` commands: custom RPCs, and zxstim-rpc's free tier and paid credits. */
export function rpcCommands() {
  const rpc = Cli.create('rpc', {
    description:
      "Which RPC each chain uses: your own, or zxstim-rpc (rpc.zxstim.com), free or with prepaid credits. Without a custom one, a chain uses zxstim-rpc: its paid route when an account is signed in (`ethnym rpc login`)",
  })

  rpc.command('list', {
    description: 'List saved RPCs, and which is active on each chain',
    mcp: readOnly,
    output: z.object({ rpcs: z.array(rpcEntry.extend({ chain: z.string(), active: z.boolean() })) }),
    run: explained(async () => {
      const s = await loadSettings()
      const rpcs = s.rpcList.map((r) => ({
        ...r,
        chain: chainNameOf(r.chainId),
        active: activeRpcFor(s, r.chainId)?.id === r.id,
      }))
      if (!rpcs.length) return said({ rpcs }, 'No RPCs of your own are saved: every chain uses zxstim-rpc (rpc.zxstim.com). `ethnym rpc add <url>` saves one.')
      const rows = rpcs.map((r) => [r.chain, r.name ?? '', r.url, r.active ? 'in use' : 'saved, not in use'])
      return said({ rpcs }, `Your RPCs. A chain without one in use uses zxstim-rpc:\n${columns(rows)}`)
    }),
  })

  rpc.command('usage', {
    description:
      "What's left on zxstim-rpc, from its last answers: it makes no request. The free calls left today (every chain and everyone on your IP share them; they reset at 00:00 UTC), and the signed-in account's credits",
    mcp: readOnly,
    output: z.object({
      allowances: z
        .array(
          z.object({
            host: z.string().describe('The RPC, e.g. rpc.zxstim.com'),
            remaining: z.number().describe('Calls left today; the full allowance when nothing was seen since 00:00 UTC'),
            limit: z.number().describe('Calls per UTC day'),
            asOf: z.string().describe('When that was true (ISO): its last answer, or 00:00 UTC if that was before'),
            resetsAt: z.string().describe('The next 00:00 UTC (ISO)'),
            refused: z.string().nullable().describe("Why it's refusing requests (its words), while that lasts; otherwise null"),
          }),
        )
        .describe('The free tier of each RPC that has said, most recent first. Empty until a command has used it'),
      credits: creditsOutput.nullable().describe('The signed-in account\'s credits, from the last paid answer or balance read; null when signed out or not seen yet'),
    }),
    run: explained(() => {
      const account = rpcAccount()
      const data = { allowances: freeAllowances(), credits: (account && creditsSeen(keyHashOf(account.apiKey))) ?? null }
      const free = data.allowances.map(
        (a) =>
          `${a.host}: ${a.remaining.toLocaleString('en-US')} of ${a.limit.toLocaleString('en-US')} free calls left today, shared by everyone on your IP. They reset at ${clockTime(a.resetsAt)} (${fromNow(a.resetsAt)}).${a.refused ? ` It is refusing requests for now: ${a.refused}` : ''}`,
      )
      const paid = data.credits
        ? `Your zxstim-rpc account had ${credits(data.credits.remaining)} ${fromNow(data.credits.asOf)}.`
        : account
          ? "Your account's credits haven't been seen yet: `ethnym rpc credits` asks."
          : 'No zxstim-rpc account is signed in: `ethnym rpc login` uses prepaid credits.'
      return said(data, [...(free.length ? free : ["No free-tier answer seen yet: it shows after a command uses zxstim-rpc."]), paid].join('\n'))
    }),
  })

  rpc.command('login', {
    description:
      "Sign in to zxstim-rpc with a wallet, to use its prepaid credits: the wallet signs a fixed message (nothing on-chain), which gives the same account in any wallet or app. Registers an API key for this device; from then on every chain without a custom RPC uses the paid route. Needs the wallet's password (the agent signs only transactions)",
    options: signInOptions,
    output: accountOutput,
    run: explained(async ({ options }) => {
      const { wallet } = await resolveWallet(options.wallet)
      const account = await signIn(wallet, { passwordFile: options.passwordFile })
      return said(account, {
        text: `${accountText(account)}\nEvery chain without an RPC of your own now uses zxstim-rpc's paid route, spending the account's credits (1 credit is one call).`,
        next: [
          { command: 'rpc credits', description: 'see how many it has' },
          { command: 'rpc pay <amount>', description: 'buy more' },
        ],
      })
    }),
  })

  rpc.command('logout', {
    description: "Forget the zxstim-rpc account on this device: chains go back to the free tier. The account and its credits stay on the server; `ethnym rpc login` gets them back",
    output: accountOutput,
    run: explained(async () => {
      const account = await signOut()
      return said(
        account,
        `Signed out of zxstim-rpc on this device: chains use its free tier again. The account and its credits stay on the server; \`ethnym rpc login\` with ${account.wallet ?? account.address} gets them back.`,
      )
    }),
  })

  rpc.command('account', {
    description: 'The zxstim-rpc account signed in here, and its credits as last seen (no request)',
    mcp: readOnly,
    output: z.object({ account: accountOutput.nullable().describe('null when none is signed in (`ethnym rpc login`)') }),
    run: explained(async () => {
      const account = rpcAccount()
      const summary: Account | null = account ? await summarize(account) : null
      if (!summary) {
        return said<{ account: Account | null }>({ account: summary }, {
          text: 'No zxstim-rpc account is signed in here: chains without an RPC of your own use its free tier.',
          next: [{ command: 'rpc login', description: 'sign in with a wallet, to use prepaid credits' }],
        })
      }
      return said({ account: summary }, accountText(summary))
    }),
  })

  rpc.command('credits', {
    description:
      "Ask zxstim-rpc for the signed-in account's credits. It looks for new payments first (at most once every 30 s per account), so this is how a payment shows up",
    mcp: readOnly,
    output: creditsOutput.extend({ address: z.string().describe("The account's wallet (full address)"), accountId: z.string() }),
    run: explained(async () => {
      const balance = await checkCredits()
      return said(balance, `The zxstim-rpc account of ${balance.address} has ${credits(balance.remaining)}: 1 credit is one RPC call.`)
    }),
  })

  rpc.command('key', {
    description:
      "Show this device's API key and the paid RPC URL for each chain, to use the credits in another wallet (MetaMask's custom network, for example). Only at a terminal, never to agents: anyone with the key spends the credits",
    // Whoever holds the key spends the credits: it must never reach an MCP client.
    mcp: false,
    output: z.object({
      apiKey: z.string(),
      keyHash: z.string(),
      urls: z.record(z.string(), z.string()).describe('The paid URL of each chain'),
    }),
    run: explained(() => {
      if (!canPrompt()) {
        throw new WalletError('TTY_REQUIRED', 'The API key is only shown at a terminal', { hint: 'Run `ethnym rpc key` yourself, in a terminal.' })
      }
      const account = requireRpcAccount()
      const data = {
        apiKey: account.apiKey,
        keyHash: keyHashOf(account.apiKey),
        urls: Object.fromEntries(chainNames.map((chain) => [chain, paidRpcUrl(chain, account.apiKey)])),
      }
      return said(
        data,
        `This device's zxstim-rpc API key:\n\n  ${data.apiKey}\n\nAnyone with it spends your credits: keep it private. To use the credits in another wallet, give it the paid RPC URL of each chain:\n${columns(chainNames.map((chain) => [chains[chain].name, paidRpcUrl(chain, account.apiKey)]))}\nIf the key leaks, \`ethnym rpc new-key\` replaces it.`,
      )
    }),
  })

  rpc.command('new-key', {
    description:
      "Replace this device's API key: registers the next one and revokes the old, for a key that leaked or was given to a wallet you no longer use. Signs the account message again (the wallet's password). Other wallets using the old key stop working",
    options: z.object({ passwordFile: passwordFileOption }),
    output: accountOutput.extend({ revoked: z.string().describe('The hash of the key revoked') }),
    run: explained(async ({ options }) => {
      const account = await newKey({ passwordFile: options.passwordFile })
      return said(
        account,
        `Replaced this device's API key: it now uses key number ${account.keyIndex}, and the old one (hash ${account.revoked}) is revoked. Wallets still using the old key stop working until you give them the new one (\`ethnym rpc key\`).`,
      )
    }),
  })

  rpc.command('pay', {
    description: `Buy zxstim-rpc credits for the signed-in account: pay RpcPay one fixed amount in ETH, USDC or USDT, from any wallet. $1 buys 10,000 credits (1 credit = 1 call). ${PAY_WAIT_TEXT}`,
    args: z.object({ amount: z.string().describe('ETH: 0.001, 0.002, 0.005, 0.01, 0.02 or 0.05. USDC or USDT: 2, 5, 10, 50 or 100') }),
    options: z.object({
      token: z.enum(['ETH', 'USDC', 'USDT']).default('USDC').describe('What to pay with. USDT on arbitrum is USD₮0. Base takes ETH and USDC'),
      chain: z.enum(PAY_CHAIN_NAMES).optional().describe('ethereum, base or arbitrum (default: the default chain). Testnet payments buy nothing'),
      wallet: z.string().optional().describe('The wallet that pays: label, address or id (default: the selected wallet). It can be any wallet, not only the account\'s'),
      rpc: rpcOption,
      speed: speedOption,
      yes: z.boolean().optional().describe("Don't ask before sending. Required without a terminal"),
      wait: waitOption.describe("Wait until it's mined, then until zxstim-rpc counts it, and read the balance (again 30 s later if it hasn't moved yet)"),
      passwordFile: passwordFileOption,
    }),
    output: z.object({
      hash: z.string(),
      explorerUrl: z.string().nullable(),
      status: z.enum(['success', 'reverted']).nullable().describe('null when not waited for'),
      signedWith: z.enum(['agent', 'password']),
      approvals: z.array(z.string()).describe('The approvals sent first (a stablecoin), by hash'),
      from: z.string().describe('The wallet that paid (full address)'),
      chain: z.string(),
      token: z.string(),
      amount: z.string().describe('As a decimal: "5", "0.005"'),
      memoIndex: z.number().describe('Which of the account\'s memos on this chain it paid: 0, 1, …'),
      credits: creditsOutput.nullable().describe('The balance read after the server counted it; null when not waited for, or the read failed'),
      credited: z.boolean().nullable().describe('Whether that balance includes this payment; null when not checked or nothing to compare with'),
      note: z.string().describe('How long the server takes to count a payment, and what to do next'),
    }),
    run: explained(async ({ args, options }) => {
      const { wallet } = await resolveWallet(options.wallet)
      const chain = options.chain ?? (await chainFrom(undefined))
      const prepared = await preparePayment({ payer: wallet, chain, token: options.token, amount: args.amount, speed: options.speed, rpcUrl: options.rpc })
      await confirmPayment(prepared, options.yes)
      const result = await executePayment(prepared, { passwordFile: options.passwordFile }, { wait: options.wait, speed: options.speed })
      const data = { ...result, from: wallet.address, chain: prepared.chain, token: prepared.symbol, amount: prepared.amount, memoIndex: prepared.memoIndex }
      const label = walletLabel(wallet)
      const approvals = data.approvals.length ? `, after ${count(data.approvals.length, 'approval')} so RpcPay can take the ${data.token}` : ''
      const balance =
        data.credits && data.credited
          ? `The account now has ${credits(data.credits.remaining)}, this payment included.`
          : data.credits
            ? `The account has ${credits(data.credits.remaining)}, without this payment yet. ${data.note}`
            : data.note
      return said(
        data,
        `Paid ${data.amount} ${data.token} from ${label} on ${chains[data.chain].name} for zxstim-rpc credits${approvals}.${agentSigned(data.signedWith, label)}\n${outcome({ ...data, replacedBy: null }, WHILE_WAITING)}\n${balance}`,
      )
    }),
  })

  rpc.command('add', {
    description: "Save an RPC for a chain, after checking it serves that chain. Use `ethnym rpc use` to switch to it",
    args: z.object({ url: z.string().describe('http(s) URL') }),
    options: z.object({ chain: chainOption, name: z.string().optional().describe('A label, e.g. "Alchemy"'), use: z.boolean().optional().describe('Make it active right away') }),
    output: rpcEntry,
    run: explained(async ({ args, options }) => {
      const entry = await addRpc({ url: args.url, name: options.name, chain: await chainFrom(options.chain) })
      if (options.use) await selectRpc(entry.id)
      const where = chainNameOf(entry.chainId)
      return said(entry, {
        text: `Saved ${entry.name ? `${entry.name} (${entry.url})` : entry.url} for ${where}, after checking it serves ${where}.${options.use ? ` ${where} uses it now.` : ''}`,
        next: options.use ? [] : [{ command: `rpc use ${entry.id}`, description: `make ${where} use it` }],
      })
    }),
  })

  rpc.command('use', {
    description: 'Make a saved RPC the active one for its chain',
    args: z.object({ rpc: z.string().describe('Id, URL or name') }),
    output: rpcEntry,
    run: explained(async ({ args }) => {
      const entry = await selectRpc(args.rpc)
      return said(entry, `${chainNameOf(entry.chainId)} now uses ${entry.name ? `${entry.name} (${entry.url})` : entry.url}.`)
    }),
  })

  rpc.command('remove', {
    description: 'Delete a saved RPC. Its chain goes back to zxstim-rpc if it was active',
    args: z.object({ rpc: z.string().describe('Id, URL or name') }),
    output: rpcEntry,
    run: explained(async ({ args }) => {
      const entry = await removeRpc(args.rpc)
      return said(entry, `Deleted the RPC ${entry.url}. If ${chainNameOf(entry.chainId)} was using it, it uses zxstim-rpc again.`)
    }),
  })

  rpc.command('reset', {
    description: 'Use zxstim-rpc again for a chain (its paid route when signed in)',
    options: z.object({ chain: chainOption }),
    output: settingsOutput,
    run: explained(async ({ options }) => {
      const chain = await chainFrom(options.chain)
      await resetRpc(chain)
      const shown = await showSettings()
      const paid = shown.rpcs.find((r) => r.chain === chain)?.paid ? ', its paid route, as an account is signed in' : ''
      return said(shown, `${chains[chain].name} uses zxstim-rpc again${paid}.`)
    }),
  })

  return rpc
}
