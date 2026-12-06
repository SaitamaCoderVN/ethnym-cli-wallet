import { type Address, decodeFunctionData, encodeFunctionData, erc20Abi, formatUnits, getAddress, type Hex, parseAbi, parseTransaction, parseUnits } from 'viem'
import { walletLabel } from '@/lib/wallet-meta'
import type { Wallet } from '@/types/wallet'
import { type ChainName, chains } from './chains'
import { WalletError } from './errors'
import { addLog } from './logs'
import { connect, type Network, rpc } from './network'
import { pendingTransactions } from './pending'
import { report } from './progress'
import { checkCredits, memoOf, requireRpcAccount, summarize } from './rpc-account'
import { type CreditsSeen, creditsSeen, keyHashOf } from './rpc-usage'
import { executeSend, prepareCall, type PreparedSend, type SendResult, type Speed } from './send'
import { type SignerOptions, walletSigner } from './signer'

/**
 * Buying zxstim-rpc credits: paying RpcPay (zxstimlabs/rpc-pay-contracts) one
 * fixed tier, tagged with the account's next unused memo (rpc-account.ts).
 * There's no claim call: zxstim-rpc finds the payment itself, once it's a few
 * blocks deep, the next time the account reads its balance or makes a paid
 * request. Only mainnet payments buy credits. Any wallet can pay for the
 * signed-in account: the memo says whose it is, privately.
 */

/** RpcPay, at one address on every chain. */
export const RPC_PAY: Address = '0xA429f17A2402ceC6cBBec9253F0a636e2b09Bac2'

export type PayChain = 'ethereum' | 'base' | 'arbitrum'
export type PayToken = 'ETH' | 'USDC' | 'USDT'
type Stablecoin = Exclude<PayToken, 'ETH'>

/**
 * Where RpcPay takes payments: its stablecoins (6 decimals) on each chain, and
 * how old a payment must be before zxstim-rpc counts it (its billing config).
 */
export const PAY_CHAINS: Record<PayChain, { confirmSec: number; tokens: Partial<Record<Stablecoin, { address: Address; symbol: string }>> }> = {
  ethereum: {
    confirmSec: 36,
    tokens: {
      USDC: { address: '0xA0b86991c6218b36c1d19D4a2e9Eb0cE3606eB48', symbol: 'USDC' },
      USDT: { address: '0xdAC17F958D2ee523a2206206994597C13D831ec7', symbol: 'USDT' },
    },
  },
  base: { confirmSec: 20, tokens: { USDC: { address: '0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913', symbol: 'USDC' } } },
  arbitrum: {
    confirmSec: 5,
    tokens: {
      USDC: { address: '0xaf88d065e77c8cC2239327C5EDb3A432268e5831', symbol: 'USDC' },
      USDT: { address: '0xFd086bC7CD5C481DCC9C85ebE478A1C0b69FCbb9', symbol: 'USD₮0' },
    },
  },
}

export const PAY_CHAIN_NAMES = Object.keys(PAY_CHAINS) as [PayChain, ...PayChain[]]

/** The only amounts RpcPay takes, so payments don't single anyone out. */
export const ETH_TIERS = ['0.001', '0.002', '0.005', '0.01', '0.02', '0.05'] as const
export const STABLE_TIERS = ['2', '5', '10', '50', '100'] as const

/** $1 buys 10,000 credits; 1 credit is one JSON-RPC call. */
export const CREDITS_PER_USD = 10_000

/** How long zxstim-rpc waits before a payment counts, and when it looks: for people paying. */
export const PAY_WAIT_TEXT =
  "zxstim-rpc counts a payment once it's a few blocks deep: 36 s after it's mined on Ethereum, 20 s on Base, 5 s on Arbitrum. It then credits it the next time you check the balance (`ethnym rpc credits`) or make a paid request, looking at most once every 30 s."

const rpcPayAbi = parseAbi([
  'function pay(bytes32 memo) payable',
  'function payToken(bytes32 memo, address token, uint256 amount)',
  'struct Payment { address token; uint64 amount; uint32 paidAt; }',
  'function paymentsBatch(bytes32[] memos) view returns (Payment[])',
])

/** Memos read per `paymentsBatch` call, as zxstim-rpc reads them: it stops at a batch with nothing paid. */
const BATCH = 20
const MAX_BATCHES = 25

/**
 * The account's next unused memo on a chain: the first unpaid one that no
 * payment sent from here is still waiting to use.
 */
async function nextMemo(network: Network, viewKey: Hex, skip: Set<string>): Promise<{ n: number; memo: Hex }> {
  report("Finding the account's next unused payment memo…")
  for (let start = 0; start < BATCH * MAX_BATCHES; start += BATCH) {
    const memos = Array.from({ length: BATCH }, (_, i) => memoOf(viewKey, network.chainId, start + i))
    const paid = await rpc(() => network.client.readContract({ address: RPC_PAY, abi: rpcPayAbi, functionName: 'paymentsBatch', args: [memos] }))
    const i = memos.findIndex((memo, j) => paid[j]!.amount === 0n && !skip.has(memo.toLowerCase()))
    if (i >= 0) return { n: start + i, memo: memos[i]! }
  }
  throw new WalletError('INVALID_INPUT', `The account's first ${BATCH * MAX_BATCHES} memos on ${network.chain} are used`)
}

/** Memos of payments sent from here that aren't mined yet. */
async function pendingMemos(chain: ChainName, rpcUrl: string | undefined): Promise<Set<string>> {
  const memos = new Set<string>()
  for (const waiting of await pendingTransactions({ chain, rpcUrl })) {
    for (const entry of waiting.sent) {
      try {
        const tx = parseTransaction(entry.raw)
        if (tx.to?.toLowerCase() !== RPC_PAY.toLowerCase() || !tx.data) continue
        const { args } = decodeFunctionData({ abi: rpcPayAbi, data: tx.data })
        memos.add(String(args[0]).toLowerCase())
      } catch {}
    }
  }
  return memos
}

type Step = { kind: 'approve'; amount: bigint } | { kind: 'pay' }

export type PreparedPayment = {
  payer: Wallet
  chain: PayChain
  token: PayToken
  symbol: string
  /** The tier, as a decimal: "0.005", "5". */
  amount: string
  units: bigint
  /** n of the memo it pays, on this chain. */
  memoIndex: number
  memo: Hex
  /** The account it pays for: the one signed in. */
  account: { address: string; wallet: string | null }
  /** Credits it buys: exact for a stablecoin, null for ETH (priced at Chainlink's ETH/USD when it's mined). */
  credits: number | null
  /** Approvals first (a stablecoin, when RpcPay's allowance is short), then the payment. */
  steps: Step[]
  /** The first step, prepared now so a missing balance shows before anything is signed. */
  first: PreparedSend
  network: Network
  /** What's about to happen, in words, for the confirmation. */
  lines: string[]
  /** Seconds after it's mined before zxstim-rpc counts it, on this chain. */
  confirmSec: number
}

/** A tier the amount is, in the token's units; or a coded error listing the tiers. */
function tierUnits(token: PayToken, amount: string): bigint {
  const tiers = token === 'ETH' ? ETH_TIERS : STABLE_TIERS
  const decimals = token === 'ETH' ? 18 : 6
  let units: bigint
  try {
    units = parseUnits(amount.trim(), decimals)
  } catch {
    units = -1n
  }
  if (!tiers.some((t) => parseUnits(t, decimals) === units)) {
    throw new WalletError('INVALID_INPUT', `RpcPay takes only these amounts in ${token}: ${tiers.join(', ')}`, {
      hint: token === 'ETH' ? 'For dollars, pay a stablecoin: --token USDC (2, 5, 10, 50 or 100).' : 'For ETH: --token ETH (0.001 to 0.05).',
    })
  }
  return units
}

function prepareStep(payment: Omit<PreparedPayment, 'first' | 'lines'>, step: Step, speed: Speed): Promise<PreparedSend> {
  const { payer, chain, network, token, units, memo } = payment
  const stable = token === 'ETH' ? undefined : PAY_CHAINS[chain].tokens[token]!
  const call =
    step.kind === 'approve'
      ? { to: stable!.address, value: 0n, data: encodeFunctionData({ abi: erc20Abi, functionName: 'approve', args: [RPC_PAY, step.amount] }) }
      : token === 'ETH'
        ? { to: RPC_PAY, value: units, data: encodeFunctionData({ abi: rpcPayAbi, functionName: 'pay', args: [memo] }) }
        : { to: RPC_PAY, value: 0n, data: encodeFunctionData({ abi: rpcPayAbi, functionName: 'payToken', args: [memo, stable!.address, units] }) }
  return prepareCall({ wallet: payer, chain, network, call, speed }).then((prepared) => ({
    ...prepared,
    text:
      step.kind === 'approve'
        ? `an approval for RpcPay ${RPC_PAY} to take ${formatUnits(step.amount, 6)} ${payment.symbol} from ${walletLabel(payer)}`
        : `${payment.amount} ${payment.symbol} to RpcPay ${RPC_PAY} for zxstim-rpc credits, from ${walletLabel(payer)}`,
  }))
}

/**
 * Prepares a payment for the signed-in account: checks the tier and the
 * balance, finds the next unused memo, and works out whether a stablecoin needs
 * approving first. Online only.
 */
export async function preparePayment({
  payer,
  chain,
  token,
  amount,
  speed = 'normal',
  rpcUrl,
}: {
  payer: Wallet
  chain: ChainName
  token: PayToken
  amount: string
  speed?: Speed | undefined
  rpcUrl?: string | undefined
}): Promise<PreparedPayment> {
  const account = requireRpcAccount()
  if (!(chain in PAY_CHAINS)) {
    throw new WalletError('INVALID_INPUT', `RpcPay payments buy credits only on ${PAY_CHAIN_NAMES.join(', ')}, not ${chain}`, {
      hint: 'Testnet payments never buy credits. Pass --chain base (or ethereum, arbitrum).',
    })
  }
  const payChain = chain as PayChain
  const stable = token === 'ETH' ? undefined : PAY_CHAINS[payChain].tokens[token]
  if (token !== 'ETH' && !stable) {
    const offered = Object.keys(PAY_CHAINS[payChain].tokens).join(' or ')
    throw new WalletError('INVALID_INPUT', `RpcPay doesn't take ${token} on ${chain}`, { hint: `Pay ETH or ${offered} there.` })
  }
  const units = tierUnits(token, amount)
  const symbol = stable?.symbol ?? 'ETH'
  const network = await connect(payChain, rpcUrl)
  const { n, memo } = await nextMemo(network, account.viewKey, await pendingMemos(payChain, rpcUrl))
  const payerAddress = getAddress(payer.address)

  const steps: Step[] = []
  if (stable) {
    report(`Reading ${walletLabel(payer)}'s ${symbol} balance and RpcPay's allowance…`)
    const [balance, allowance] = await rpc(() =>
      Promise.all([
        network.client.readContract({ address: stable.address, abi: erc20Abi, functionName: 'balanceOf', args: [payerAddress] }),
        network.client.readContract({ address: stable.address, abi: erc20Abi, functionName: 'allowance', args: [payerAddress, RPC_PAY] }),
      ]),
    )
    if (balance < units) {
      throw new WalletError('INSUFFICIENT_FUNDS', `${walletLabel(payer)} has ${formatUnits(balance, 6)} ${symbol} on ${chain}, and this needs ${formatUnits(units, 6)}`)
    }
    // USDT refuses to change one allowance to another, so a short one goes to 0 first.
    if (allowance < units) steps.push(...(allowance > 0n ? [{ kind: 'approve' as const, amount: 0n }] : []), { kind: 'approve', amount: units })
  } else {
    // Before the gas estimate, which an RPC refuses with a vaguer error when the value alone is too much.
    report(`Reading ${walletLabel(payer)}'s balance…`)
    const balance = await rpc(() => network.client.getBalance({ address: payerAddress }))
    if (balance < units) {
      throw new WalletError('INSUFFICIENT_FUNDS', `${walletLabel(payer)} has ${formatUnits(balance, 18)} ETH on ${chain}, and this needs ${formatUnits(units, 18)} plus the network fee`)
    }
  }
  steps.push({ kind: 'pay' })

  const summary = await summarize(account)
  const credits = stable ? Number(units / 1_000_000n) * CREDITS_PER_USD : null
  const confirmSec = PAY_CHAINS[payChain].confirmSec
  const base = {
    payer,
    chain: payChain,
    token,
    symbol,
    amount: formatUnits(units, stable ? 6 : 18),
    units,
    memoIndex: n,
    memo,
    account: { address: summary.address, wallet: summary.wallet },
    credits,
    steps,
    network,
    confirmSec,
  }
  const first = await prepareStep(base, steps[0]!, speed)
  const approvals = steps.filter((s) => s.kind === 'approve').length
  const lines = [
    `Pay ${base.amount} ${symbol} to RpcPay ${RPC_PAY} on ${chain}`,
    `From: ${walletLabel(payer)}  ${payer.address}`,
    `For: the zxstim-rpc account of ${summary.wallet ? `${summary.wallet}  ` : ''}${summary.address} (memo #${n} on ${chain})`,
    ...(approvals ? [`First: ${approvals === 2 ? 'two transactions approve' : 'a transaction approves'} RpcPay to take the ${symbol}`] : []),
    credits !== null
      ? `Buys ${credits.toLocaleString('en-US')} credits (1 credit = 1 RPC call)`
      : "Buys credits at Chainlink's ETH/USD when it's mined ($1 = 10,000 credits; 1 credit = 1 RPC call)",
    `zxstim-rpc counts it ${confirmSec} s after it's mined on ${chain} (Ethereum 36 s, Base 20 s, Arbitrum 5 s).`,
  ]
  return { ...base, first, lines }
}

export type PaymentResult = {
  hash: Hex
  explorerUrl: string | null
  status: 'success' | 'reverted' | null
  signedWith: 'agent' | 'password'
  /** The approvals sent first, by hash. */
  approvals: Hex[]
  /** The balance read after waiting for the server to count the payment; null when not waited for, or the read failed. */
  credits: CreditsSeen | null
  /** Whether that balance includes this payment: true, false (not yet), or null (not checked). */
  credited: boolean | null
  /** How long the server waits, and what to do next. */
  note: string
}

let confirmWaitScale = 1

/** zxstim-rpc looks for an account's payments at most this often; a balance read in between answers without looking. */
const SCAN_RATION_MS = 30_000

/** For tests: how much of a chain's confirmation time to wait before reading the balance (0 skips the wait). */
export function setConfirmWaitScale(scale: number | null): void {
  confirmWaitScale = scale ?? 1
}

/**
 * Sends a prepared payment: the approvals, each waited for, then the payment.
 * With `wait` (the default) it waits until the payment is mined, then until the
 * server counts it, and reads the balance once to see it credited.
 */
export async function executePayment(
  prepared: PreparedPayment,
  signerOptions: SignerOptions = {},
  { wait = true, speed = 'normal' }: { wait?: boolean; speed?: Speed } = {},
): Promise<PaymentResult> {
  const signer = await walletSigner(prepared.payer, signerOptions)
  const before = creditsSeen(keyHashOf(requireRpcAccount().apiKey))?.remaining
  const approvals: Hex[] = []
  let result: SendResult | undefined
  for (const [i, step] of prepared.steps.entries()) {
    const send = i === 0 ? prepared.first : await prepareStep(prepared, step, speed)
    const last = i === prepared.steps.length - 1
    // A payment in ETH is a send of ETH, for the history; approvals and token payments aren't.
    result = await executeSend(send, signerOptions, { signer, wait: last ? wait : true, record: last && prepared.token === 'ETH' })
    if (!last) approvals.push(result.hash)
  }
  const sent = result!
  const where = `${prepared.chain}'s ${prepared.confirmSec} s`
  let credits: CreditsSeen | null = null
  let credited: boolean | null = null
  if (wait && sent.status === 'success') {
    report(`Waiting ${prepared.confirmSec} s: zxstim-rpc counts a payment on ${prepared.chain} once it's that old…`)
    await Bun.sleep((prepared.confirmSec + 3) * 1000 * confirmWaitScale)
    try {
      credits = await checkCredits()
      // Without a balance seen before, there's nothing to compare with.
      credited = before === undefined ? null : credits.remaining > before
      if (credited === false) {
        // That read may have come within 30 s of the server's last look (a 402,
        // or another read), and answered without looking. One more, once 30 s
        // have passed since it, is past any such window.
        report('Not counted yet: zxstim-rpc looks for payments at most once every 30 s. Asking again in 30 s…')
        await Bun.sleep((SCAN_RATION_MS + 1000) * confirmWaitScale)
        credits = await checkCredits()
        credited = credits.remaining > before!
      }
    } catch {}
  }
  await addLog({
    action: 'rpc.pay',
    text: `Paid ${prepared.amount} ${prepared.symbol} to RpcPay ${RPC_PAY} for the zxstim-rpc account of ${prepared.account.address} (memo #${prepared.memoIndex} on ${prepared.chain})`,
    wallets: [prepared.payer],
    chain: prepared.chain,
    txHash: sent.hash,
  })
  const note = !wait
    ? `Not waited for. ${PAY_WAIT_TEXT}`
    : credited
      ? `Credited. ${PAY_WAIT_TEXT}`
      : credited === null && credits
        ? `The balance is ${credits.remaining.toLocaleString('en-US')} credits. ${PAY_WAIT_TEXT}`
        : `Not credited yet, after ${where} wait and another look 30 s later. Check again in a minute with \`ethnym rpc credits\`. ${PAY_WAIT_TEXT}`
  return { hash: sent.hash, explorerUrl: sent.explorerUrl, status: sent.status, signedWith: sent.signedWith, approvals, credits, credited, note }
}

/** For the UI: the chains, tokens and tiers RpcPay takes. */
export function payOptions(chain: PayChain): { token: PayToken; symbol: string; tiers: readonly string[] }[] {
  return [
    { token: 'ETH', symbol: chains[chain].nativeCurrency.symbol, tiers: ETH_TIERS },
    ...(Object.entries(PAY_CHAINS[chain].tokens) as [Stablecoin, { symbol: string }][]).map(([token, t]) => ({ token, symbol: t.symbol, tiers: STABLE_TIERS })),
  ]
}
