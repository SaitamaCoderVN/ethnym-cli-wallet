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
    run: async () => {
      const s = await loadSettings()
      return {
        rpcs: s.rpcList.map((r) => ({
          ...r,
          chain: chainList.find((c) => c.id === r.chainId)?.name ?? `chain ${r.chainId}`,
          active: activeRpcFor(s, r.chainId)?.id === r.id,
        })),
      }
    },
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
    run: () => {
      const account = rpcAccount()
      return { allowances: freeAllowances(), credits: (account && creditsSeen(keyHashOf(account.apiKey))) ?? null }
    },
  })

  rpc.command('login', {
    description:
      "Sign in to zxstim-rpc with a wallet, to use its prepaid credits: the wallet signs a fixed message (nothing on-chain), which gives the same account in any wallet or app. Registers an API key for this device; from then on every chain without a custom RPC uses the paid route. Needs the wallet's password (the agent signs only transactions)",
    options: signInOptions,
    output: accountOutput,
    run: async ({ options }) => {
      const { wallet } = await resolveWallet(options.wallet)
      return signIn(wallet, { passwordFile: options.passwordFile })
    },
  })

  rpc.command('logout', {
    description: "Forget the zxstim-rpc account on this device: chains go back to the free tier. The account and its credits stay on the server; `ethnym rpc login` gets them back",
    output: accountOutput,
    run: () => signOut(),
  })

  rpc.command('account', {
    description: 'The zxstim-rpc account signed in here, and its credits as last seen (no request)',
    mcp: readOnly,
    output: z.object({ account: accountOutput.nullable().describe('null when none is signed in (`ethnym rpc login`)') }),
    run: async () => {
      const account = rpcAccount()
      return { account: account ? await summarize(account) : null }
    },
  })

  rpc.command('credits', {
    description:
      "Ask zxstim-rpc for the signed-in account's credits. It looks for new payments first (at most once every 30 s per account), so this is how a payment shows up",
    mcp: readOnly,
    output: creditsOutput.extend({ address: z.string().describe("The account's wallet (full address)"), accountId: z.string() }),
    run: () => checkCredits(),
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
    run: () => {
      if (!canPrompt()) {
        throw new WalletError('TTY_REQUIRED', 'The API key is only shown at a terminal', { hint: 'Run `ethnym rpc key` yourself, in a terminal.' })
      }
      const account = requireRpcAccount()
      return {
        apiKey: account.apiKey,
        keyHash: keyHashOf(account.apiKey),
        urls: Object.fromEntries(chainNames.map((chain) => [chain, paidRpcUrl(chain, account.apiKey)])),
      }
    },
  })

  rpc.command('new-key', {
    description:
      "Replace this device's API key: registers the next one and revokes the old, for a key that leaked or was given to a wallet you no longer use. Signs the account message again (the wallet's password). Other wallets using the old key stop working",
    options: z.object({ passwordFile: passwordFileOption }),
    output: accountOutput.extend({ revoked: z.string().describe('The hash of the key revoked') }),
    run: ({ options }) => newKey({ passwordFile: options.passwordFile }),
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
    run: async ({ args, options }) => {
      const { wallet } = await resolveWallet(options.wallet)
      const chain = options.chain ?? (await chainFrom(undefined))
      const prepared = await preparePayment({ payer: wallet, chain, token: options.token, amount: args.amount, speed: options.speed, rpcUrl: options.rpc })
      await confirmPayment(prepared, options.yes)
      const result = await executePayment(prepared, { passwordFile: options.passwordFile }, { wait: options.wait, speed: options.speed })
      return { ...result, from: wallet.address, chain: prepared.chain, token: prepared.symbol, amount: prepared.amount, memoIndex: prepared.memoIndex }
    },
  })

  rpc.command('add', {
    description: "Save an RPC for a chain, after checking it serves that chain. Use `ethnym rpc use` to switch to it",
    args: z.object({ url: z.string().describe('http(s) URL') }),
    options: z.object({ chain: chainOption, name: z.string().optional().describe('A label, e.g. "Alchemy"'), use: z.boolean().optional().describe('Make it active right away') }),
    output: rpcEntry,
    run: async ({ args, options }) => {
      const entry = await addRpc({ url: args.url, name: options.name, chain: await chainFrom(options.chain) })
      if (options.use) await selectRpc(entry.id)
      return entry
    },
  })

  rpc.command('use', {
    description: 'Make a saved RPC the active one for its chain',
    args: z.object({ rpc: z.string().describe('Id, URL or name') }),
    output: rpcEntry,
    run: ({ args }) => selectRpc(args.rpc),
  })

  rpc.command('remove', {
    description: 'Delete a saved RPC. Its chain goes back to zxstim-rpc if it was active',
    args: z.object({ rpc: z.string().describe('Id, URL or name') }),
    output: rpcEntry,
    run: ({ args }) => removeRpc(args.rpc),
  })

  rpc.command('reset', {
    description: 'Use zxstim-rpc again for a chain (its paid route when signed in)',
    options: z.object({ chain: chainOption }),
    output: settingsOutput,
    run: async ({ options }) => {
      await resetRpc(await chainFrom(options.chain))
      return showSettings()
    },
  })

  return rpc
}
