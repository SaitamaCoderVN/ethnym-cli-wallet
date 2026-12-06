import { Cli, z } from 'incur'
import { walletLabel } from '@/lib/wallet-meta'
import { DELEGATES, DELEGATION_ABOUT } from '../lib/delegates'
import { type DelegationResult, delegationState, executeDelegation, findDelegate, type PreparedDelegation, prepareDelegation, stateText } from '../lib/delegation'
import { WalletError } from '../lib/errors'
import { canPrompt, confirm } from '../lib/prompt'
import { resolveWallet } from '../lib/wallets'
import { agentSigned, explained, named, outcome, said } from './explain'
import { chainFrom, chainOption, ownerAddress, passwordFileOption, rpcOption, speedOption, waitOption } from './shared'
import { chains } from '../lib/chains'

export const delegation = Cli.create('delegation', {
  description: `${DELEGATION_ABOUT} ethnym delegates to three contracts only: see \`ethnym delegation contracts\`.`,
})

const readOnly = { annotations: { readOnlyHint: true } } as const
const delegateIds = DELEGATES.map((d) => d.id) as [string, ...string[]]

const changeOptions = {
  wallet: z.string().optional().describe('Wallet: label, address or id (default: the selected wallet)'),
  chain: chainOption,
  rpc: rpcOption,
  speed: speedOption,
  yes: z.boolean().optional().describe("Don't ask before sending. Required without a terminal"),
  wait: waitOption,
  passwordFile: passwordFileOption,
  gasStation: z
    .boolean()
    .optional()
    .describe('The gas station sends it and pays the fee (`ethnym settings gas-station`): the wallet only signs the authorization, and needs no ETH'),
}
type ChangeOptions = z.infer<z.ZodObject<typeof changeOptions>>

const changeOutput = z.object({
  hash: z.string(),
  status: z.enum(['success', 'reverted']).nullable().describe('null when not waited for, or replaced'),
  replacedBy: z.string().nullable().describe('Another transaction with its nonce, mined instead (it was sped up or cancelled meanwhile), or null'),
  explorerUrl: z.string().nullable(),
  signedWith: z.enum(['agent', 'password']),
  address: z.string().describe('The account (full address)'),
  chain: z.string(),
  contract: z.string().nullable().describe('The contract it delegates to now, or null when removed'),
  delegate: z.string().nullable().describe(`${delegateIds.join(', ')}, or null when removed`),
  previous: z.string().nullable().describe('The contract it delegated to before, or null'),
  gasStation: z.string().nullable().describe('The gas station that sent it and paid the fee, or null'),
})

/** Shows the change and asks, at a terminal. Without one, --yes is required. */
async function confirmChange(prepared: PreparedDelegation, yes: boolean | undefined): Promise<void> {
  if (yes) return
  if (!canPrompt()) throw new WalletError('TTY_REQUIRED', 'Changing a delegation needs confirmation', { hint: 'Pass --yes to send it without a prompt.' })
  process.stderr.write(`\nAccount: ${walletLabel(prepared.wallet)}  ${prepared.wallet.address}\n${prepared.description.join('\n')}\n\n`)
  if (!(await confirm('Sign and send?'))) throw new WalletError('INVALID_INPUT', 'Cancelled')
}

async function change(contract: string | null, options: ChangeOptions) {
  const { wallet } = await resolveWallet(options.wallet)
  const chain = await chainFrom(options.chain)
  const delegate = contract === null ? null : findDelegate(contract)
  const prepared = await prepareDelegation({ wallet, chain, rpcUrl: options.rpc, delegate, speed: options.speed, gasStation: options.gasStation })
  await confirmChange(prepared, options.yes)
  const result: DelegationResult = await executeDelegation(prepared, { passwordFile: options.passwordFile }, { wait: options.wait })
  const data = {
    ...result,
    address: wallet.address,
    chain,
    contract: delegate?.address ?? null,
    delegate: delegate?.id ?? null,
    previous: prepared.current.kind === 'delegated' ? prepared.current.contract : null,
    gasStation: prepared.gasStation?.address ?? null,
  }
  const label = walletLabel(wallet)
  const where = chains[chain].name
  const before = data.previous ? ` It delegated to ${data.previous} before.` : ''
  const did = delegate
    ? `Delegated ${label} (${wallet.address}) to ${delegate.name} on ${where} (EIP-7702): the account keeps its key and address, and runs ${delegate.name}'s code when called. ${delegate.summary}${before}`
    : `Removed ${label}'s delegation on ${where}: it is a plain account again, with its key and address unchanged.${before}`
  const station = data.gasStation ? ` The gas station ${data.gasStation} sent it and paid the fee.` : ''
  return said(data, `${did}${station}${agentSigned(result.signedWith, label)}\n${outcome(data)}`)
}

delegation.command('contracts', {
  description: 'The contracts ethnym delegates to, with what each one does. Works offline',
  mcp: readOnly,
  output: z.object({
    contracts: z.array(
      z.object({
        id: z.string().describe('What `ethnym delegation set` takes'),
        name: z.string(),
        by: z.string(),
        address: z.string().describe('The same on every chain ethnym supports'),
        summary: z.string(),
        details: z.array(z.string()),
        sponsored: z.boolean().describe('Another wallet can send, and pay the gas for, a batch the account signed'),
        source: z.string(),
      }),
    ),
  }),
  run: explained(() => {
    const contracts = DELEGATES.map((d) => ({ ...d, details: [...d.details] }))
    const parts = contracts.map((d) =>
      [`${d.name} (\`ethnym delegation set ${d.id}\`), by ${d.by}`, `  ${d.summary}`, ...d.details.map((l) => `  - ${l}`), `  Address on every chain: ${d.address}`, `  Source: ${d.source}`].join('\n'),
    )
    return said({ contracts }, `${DELEGATION_ABOUT} ethnym delegates to these contracts only:\n\n${parts.join('\n\n')}`)
  }),
})

delegation.command('show', {
  description: 'What an account delegates to on a chain: one of ethnym’s contracts, another one, or nothing',
  args: z.object({ account: z.string().optional().describe('Address, ENS name, wallet label or contact name (default: the selected wallet)') }),
  options: z.object({ chain: chainOption, rpc: rpcOption }),
  alias: { chain: 'c' },
  mcp: readOnly,
  output: z.object({
    address: z.string(),
    chain: z.string(),
    state: z.enum(['none', 'delegated', 'contract']).describe('none: a plain account; contract: not an account with a key'),
    contract: z.string().nullable().describe('The contract it delegates to'),
    delegate: z.string().nullable().describe(`${delegateIds.join(', ')}, or null when it isn't one of ethnym's`),
    name: z.string().nullable(),
    text: z.string(),
  }),
  run: explained(async ({ args, options }) => {
    const chain = await chainFrom(options.chain)
    const owner = await ownerAddress(args.account, chain, options.rpc)
    const { address } = owner
    const state = await delegationState(address, chain, options.rpc)
    const data = {
      address,
      chain,
      state: state.kind,
      contract: state.kind === 'delegated' ? state.contract : null,
      delegate: state.kind === 'delegated' ? (state.delegate?.id ?? null) : null,
      name: state.kind === 'delegated' ? (state.delegate?.name ?? null) : null,
      text: stateText(state),
    }
    const who = named(address, owner.ensName ?? owner.walletLabel)
    const where = chains[chain].name
    const text =
      state.kind === 'none'
        ? `${who} has no delegation on ${where}: it is a plain account.`
        : state.kind === 'contract'
          ? `${who} is a contract on ${where}, not an account with a key, so it can't delegate.`
          : `On ${where}, ${who} ${stateText(state).replace(/^Delegates/, 'delegates')}.`
    return said(data, {
      text,
      next: state.kind === 'contract' ? [] : [{ command: 'delegation contracts', description: 'what each contract ethnym delegates to does' }],
    })
  }),
})

delegation.command('set', {
  description: 'Delegate the wallet to one of ethnym’s contracts on a chain (EIP-7702), or switch to another. The wallet sends it and pays the fee, or the gas station does with --gas-station',
  args: z.object({ contract: z.string().describe(`The contract: ${delegateIds.join(', ')}. \`ethnym delegation contracts\` says what each one does`) }),
  options: z.object(changeOptions),
  alias: { chain: 'c', yes: 'y' },
  output: changeOutput,
  examples: [
    { args: { contract: 'calibur' }, options: { chain: 'base' }, description: 'Delegate the selected wallet to Calibur on Base' },
    { args: { contract: 'simple7702' }, description: 'Delegate to Simple7702Account on your default chain' },
    { args: { contract: 'calibur' }, options: { gasStation: true }, description: 'Have the gas station send it and pay: the wallet needs no ETH' },
  ],
  run: explained(async ({ args, options }) => change(args.contract, options)),
})

delegation.command('remove', {
  description: 'Remove the wallet’s delegation on a chain: it becomes a plain account again. The wallet sends it and pays the fee, or the gas station does with --gas-station',
  options: z.object(changeOptions),
  alias: { chain: 'c', yes: 'y' },
  output: changeOutput,
  run: explained(async ({ options }) => change(null, options)),
})
