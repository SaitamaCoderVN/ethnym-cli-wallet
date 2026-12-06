import { type Address, erc20Abi, erc721Abi, formatUnits, getAddress, type Hex, isAddressEqual } from 'viem'
import { isPasskeyWallet, walletLabel } from '@/lib/wallet-meta'
import type { SafeRecord } from '@/types/safe'
import type { Wallet } from '@/types/wallet'
import { recordTransaction } from '../transactions'
import { addLog } from '../logs'
import { describeSafeTx } from '../agent/describe'
import { type ChainName, chains } from '../chains'
import { WalletError } from '../errors'
import { connect, type Network, resolveTarget, rpc, type Target } from '../network'
import { report } from '../progress'
import { type Asset, amountText, estimate, executeSend, findNamed, parseAmount, prepareCall, refuseMessageToContract, type SendResult, type Speed, sendCall, sendMessage, targetText } from '../send'
import { lockedSignersError, type SignerOptions, walletSigner } from '../signer'
import { loadState, loadWallets } from '../wallets'
import { deployableSetup, deploySavedSafe, type PreparedDeployment, prepareSafeDeployment, safeOnNetwork, thresholdLabel } from './create'
import { type ApprovalSent, approvalReviewLines, executeApproval, loadProposals, maxFeeText, type PreparedApproval, prepareApproval, proposalFor, type ShareLink } from './proposals'
import { deployAndExecuteCall, execTransactionCall, type OwnerSignature, packSignatures, plainSafeTx, type SafeTx, safeTxHashes, safeTxTypedData } from './safe-tx'
import { setSafeNetwork } from './safes'
import type { SafeState } from './state'

// Sending from a Safe.
// - When this device holds enough of its signers, each signs the Safe
//   transaction (EIP-712, free), then one wallet (the executor) sends
//   execTransaction and pays the network fee. On a network where the Safe isn't
//   deployed yet, the same transaction deploys it first, as Safe{Wallet}'s "pay
//   later" does.
// - Otherwise it's proposed: each signer here approves it on-chain right away
//   (proposals.ts), and the other signers approve from the link. Approvals need
//   the Safe deployed, so on a new network the proposal deploys it first.

export type SafeSendInput = {
  safe: SafeRecord
  chain: ChainName
  rpcUrl?: string | undefined
  /** 0x address, ENS name, wallet label or contact name. */
  to: string
  asset: Asset
  /** Decimal amount, or "max" for everything the Safe holds. Not used for NFTs. */
  amount?: string | undefined
  /** Text to send with native currency, public on-chain (message.ts). Blank means none. */
  message?: string | undefined
  /** The wallet that sends the transaction and pays its fee. Default: a signer, the selected wallet first. */
  executor?: Wallet | undefined
  speed?: Speed | undefined
  /** Wallets that may sign. Default: the saved ones. The UI adds its session wallet. */
  wallets?: Wallet[] | undefined
  /** Signers' wallets left out of `wallets` because they're locked (readyToSign): named when nobody else here can sign. */
  locked?: Wallet[] | undefined
}

export type PreparedSafeSend = {
  safe: SafeRecord
  chain: ChainName
  network: Network
  state: SafeState & { counterfactual: boolean }
  recipient: Target
  asset: Asset
  /** In the asset's smallest unit; 1 for an NFT. */
  value: bigint
  /** The message it carries, as sent. */
  message?: string | undefined
  safeTx: SafeTx
  safeTxHash: Hex
  /** The Safe transaction in words, as the agent's dialog shows it. */
  description: string[]
  /** execute: this device has enough signers and runs it now. propose: its signers here approve on-chain, and the others approve from the link. */
  mode: 'execute' | 'propose'
  /** The wallets on this device that sign: as many as the threshold, or (proposing) all of them. */
  signers: Wallet[]
  /** Who sends it and pays: the execution, or (proposing) the deployment when one is needed. */
  executor: Wallet
  /** Proposing on a network where the Safe isn't deployed: the deployment, sent first. */
  deployment: PreparedDeployment | null
  /** Proposing on a deployed Safe: the approvals, with their fees. Null until a deployment is done. */
  approval: PreparedApproval | null
  speed: Speed
  wallets: Wallet[] | undefined
}

/** The token's symbol and decimals, for descriptions. */
const hintFor = (asset: Asset) => (asset.kind === 'erc20' ? { symbol: asset.token.symbol, decimals: asset.token.decimals } : undefined)

/** Builds and checks a send from a Safe, without signing anything. */
export async function prepareSafeSend(input: SafeSendInput): Promise<PreparedSafeSend> {
  const { safe, asset } = input
  const network = await connect(input.chain, input.rpcUrl)
  const { client } = network
  const state = await safeOnNetwork(safe, network)
  // First: without any of its signers here, nothing else matters.
  const { mode, signers, executor } = await pickSigners(state, input.wallets, input.executor, input.locked)
  const safeAddress = getAddress(safe.address)
  const text = input.message?.trim() || undefined
  const message = sendMessage(asset, input.chain, text)
  const recipient = await resolveTarget(input.to, { findWallet: findNamed })
  if (message) await refuseMessageToContract(network, recipient)
  const max = input.amount?.trim().toLowerCase() === 'max'

  let value: bigint
  if (asset.kind === 'native') {
    report('Checking the Safe’s balance…')
    const balance = await rpc(() => client.getBalance({ address: safeAddress }))
    value = max ? balance : parseAmount(input.amount, chains[input.chain].nativeCurrency.decimals)
    if (value === 0n) throw new WalletError('INSUFFICIENT_FUNDS', max ? 'The Safe has nothing to send' : 'Amount must be greater than 0')
    if (value > balance) throw new WalletError('INSUFFICIENT_FUNDS', `The Safe has ${formatUnits(balance, 18)} ${chains[input.chain].nativeCurrency.symbol}`)
  } else if (asset.kind === 'erc20') {
    report(`Checking the Safe’s ${asset.token.symbol} balance…`)
    const held = await rpc(() => client.readContract({ address: getAddress(asset.token.address), abi: erc20Abi, functionName: 'balanceOf', args: [safeAddress] }))
    value = max ? held : parseAmount(input.amount, asset.token.decimals)
    if (value === 0n) throw new WalletError('INSUFFICIENT_FUNDS', max ? `The Safe has no ${asset.token.symbol}` : 'Amount must be greater than 0')
    if (value > held) throw new WalletError('INSUFFICIENT_FUNDS', `The Safe has ${formatUnits(held, asset.token.decimals)} ${asset.token.symbol}`)
  } else {
    value = 1n
    report(`Checking the Safe owns #${asset.tokenId}…`)
    const owner = await estimate(() => client.readContract({ address: getAddress(asset.contract), abi: erc721Abi, functionName: 'ownerOf', args: [asset.tokenId] }))
    if (!isAddressEqual(owner, safeAddress)) throw new WalletError('NOT_OWNER', `Token #${asset.tokenId} is owned by ${getAddress(owner)}, not the Safe`)
  }

  const safeTx = plainSafeTx(sendCall(asset, safeAddress, recipient.address, value, message), state.nonce)
  const { safeTxHash } = safeTxHashes(safeAddress, network.chainId, safeTx)
  const { lines, problems } = describeSafeTx(network.chainId, safeAddress, safeTx, hintFor(asset))
  if (problems.length) throw new WalletError('UNSAFE_TRANSACTION', problems.join('; '))
  const notes = await nonceNotes(input.chain, safeAddress, state.nonce, safeTxHash, mode)
  const speed = input.speed ?? 'normal'
  let deployment: PreparedDeployment | null = null
  let approval: PreparedApproval | null = null
  if (mode === 'propose') {
    if (state.counterfactual) {
      deployment = await prepareSafeDeployment({ safe, chain: input.chain, payer: executor, speed, rpcUrl: input.rpcUrl })
      await checkApprovalFunds(network, signers, executor, deployment)
    } else approval = await prepareApproval({ proposal: await proposalFor(network, safeAddress, safeTx), wallets: input.wallets, locked: input.locked, executor: input.executor, speed })
  }
  return {
    safe,
    chain: input.chain,
    network,
    state,
    recipient,
    asset,
    value,
    ...(text && message ? { message: text } : {}),
    safeTx,
    safeTxHash,
    description: [...lines, ...state.warnings.map((w) => `Note: ${w}`), ...notes],
    mode,
    signers,
    executor,
    deployment,
    approval,
    speed,
    wallets: input.wallets,
  }
}

/** Gas an approval takes at most, roughly: approveHash plus the Safe transaction it carries. */
const APPROVAL_GAS = 80_000n

/**
 * Before deploying a Safe so its signers here can approve: each must afford an
 * approval, and the payer the deployment too, so nothing is left half done.
 * The approvals' real fees are worked out once the Safe is there.
 */
async function checkApprovalFunds(network: Network, signers: Wallet[], payer: Wallet, deployment: PreparedDeployment) {
  const tx = deployment.send?.transaction
  if (!tx) return
  const maxFee = tx.maxFeePerGas ?? 0n
  const symbol = chains[network.chain].nativeCurrency.symbol
  report('Checking each signer can pay for an approval…')
  for (const wallet of signers) {
    const pays = isAddressEqual(wallet.address as Address, payer.address as Address)
    const need = APPROVAL_GAS * maxFee + (pays ? tx.gas * maxFee : 0n)
    const balance = await rpc(() => network.client.getBalance({ address: getAddress(wallet.address) }))
    if (balance < need) {
      throw new WalletError(
        'INSUFFICIENT_FUNDS',
        `${walletLabel(wallet)} needs about ${formatUnits(need, 18)} ${symbol} on ${chains[network.chain].name} to ${pays ? 'deploy the Safe and approve' : 'approve'}, and has ${formatUnits(balance, 18)}`,
      )
    }
  }
}

/** Proposals saved here at the same nonce: running or proposing this one competes with them. */
async function nonceNotes(chain: ChainName, safe: Address, nonce: bigint, safeTxHash: Hex, mode: 'execute' | 'propose'): Promise<string[]> {
  const waiting = (await loadProposals()).filter(
    (p) => p.chain === chain && isAddressEqual(p.safe as Address, safe) && BigInt(p.tx.nonce) === nonce && !p.executedTx && p.safeTxHash.toLowerCase() !== safeTxHash.toLowerCase(),
  )
  return waiting.map((p) =>
    mode === 'execute'
      ? `Note: this uses nonce ${nonce}, so the proposal waiting there (${p.safeTxHash}) can never run`
      : `Note: another proposal is waiting at nonce ${nonce} (${p.safeTxHash}); whichever gets enough approvals first runs, and the other can't`,
  )
}

/**
 * The signers on this device: the executor and the selected wallet first, then
 * the others in the Safe's order. With enough of them it executes (up to the
 * threshold sign); with fewer, they all approve it on-chain, and the others,
 * locked ones here included, approve from the link. Passkey wallets can't
 * sign here.
 */
async function pickSigners(
  state: SafeState,
  given: Wallet[] | undefined,
  executor: Wallet | undefined,
  locked: Wallet[] = [],
): Promise<{ mode: 'execute' | 'propose'; signers: Wallet[]; executor: Wallet }> {
  const wallets = given ?? (await loadWallets())
  const selectedId = (await loadState()).activeWallet?.id
  const usable = wallets.filter((w) => !isPasskeyWallet(w))
  const byOwner = state.owners
    .map((owner) => usable.find((w) => isAddressEqual(w.address as Address, owner)))
    .filter((w): w is Wallet => !!w)
  const rank = (w: Wallet) => (executor && isAddressEqual(w.address as Address, executor.address as Address) ? 0 : w.id === selectedId ? 1 : 2)
  const ordered = byOwner.toSorted((a, b) => rank(a) - rank(b))
  if (ordered.length >= state.threshold) {
    const signers = ordered.slice(0, state.threshold)
    return { mode: 'execute', signers, executor: executor ?? signers[0]! }
  }
  if (!ordered.length) {
    const waiting = locked.filter((w) => state.owners.some((owner) => isAddressEqual(getAddress(w.address), owner)))
    if (waiting.length) throw lockedSignersError(waiting)
    throw new WalletError('SAFE_THRESHOLD_NOT_MET', `This needs ${state.threshold} of the Safe's ${state.owners.length} signers, and none of them are on this device`, {
      hint: "Import one of its signers' wallets here to propose it, or ask a signer to.",
    })
  }
  return { mode: 'propose', signers: ordered, executor: executor ?? ordered[0]! }
}

export type SafeSendResult =
  | (SendResult & {
      mode: 'executed'
      safeTxHash: Hex
      signers: Address[]
      executor: Address
      /** True when this transaction also deployed the Safe on the network. */
      deployed: boolean
    })
  | {
      mode: 'proposed'
      safeTxHash: Hex
      /** The approvals sent from this device. */
      approvals: ApprovalSent[]
      approvedBy: Address[]
      threshold: number
      /** What to send the other signers. */
      share: ShareLink
      /** True when the Safe was deployed on the network first. */
      deployed: boolean
      deploymentHash: Hex | null
    }

/**
 * Collects the signatures, then sends execTransaction from the executor (with
 * the deployment first when the Safe isn't on this network yet), waits for it,
 * and records it. `passwords` holds typed passwords by wallet id.
 */
export async function executeSafeSend(
  prepared: PreparedSafeSend,
  { passwords = {}, ...signerOptions }: SignerOptions & { passwords?: Record<string, string> } = {},
  { wait = true }: { wait?: boolean } = {},
): Promise<SafeSendResult> {
  const { safe, network, safeTx, safeTxHash, state, asset } = prepared
  const safeAddress = getAddress(safe.address)
  const hint = hintFor(asset)
  if (prepared.mode === 'propose') {
    let deploymentHash: Hex | null = null
    if (prepared.deployment) {
      report(`Deploying the Safe on ${chains[prepared.chain].name}, so its signers can approve on-chain…`)
      const { result } = await deploySavedSafe(safe, prepared.deployment, { ...signerOptions, password: passwords[prepared.executor.id] })
      deploymentHash = result?.hash ?? null
    }
    const approval =
      prepared.approval ?? (await prepareApproval({ proposal: await proposalFor(network, safeAddress, safeTx), wallets: prepared.wallets, speed: prepared.speed }))
    const result = await executeApproval(approval, { passwords, ...signerOptions }, { wait })
    if (result.mode !== 'approve') throw new WalletError('INVALID_INPUT', 'Expected approvals, not an execution')
    return {
      mode: 'proposed',
      safeTxHash,
      approvals: result.approvals,
      approvedBy: result.approvedBy,
      threshold: result.threshold,
      share: result.share,
      deployed: !!prepared.deployment,
      deploymentHash,
    }
  }
  const accounts = new Map<string, Awaited<ReturnType<typeof walletSigner>>>()
  const signatures: OwnerSignature[] = []
  for (const wallet of prepared.signers) {
    const account = await walletSigner(wallet, { ...signerOptions, password: passwords[wallet.id], hint })
    accounts.set(wallet.id, account)
    if (account.via === 'password') report(`Signing as ${walletLabel(wallet)}…`)
    signatures.push({ signer: getAddress(wallet.address), signature: await account.signTypedData(safeTxTypedData(safeAddress, network.chainId, safeTx)) })
  }
  const packed = await packSignatures(safeTxHash, signatures)
  const call = state.counterfactual ? deployAndExecuteCall(deployableSetup(safe), safeAddress, safeTx, packed) : execTransactionCall(safeAddress, safeTx, packed)
  const outer = await prepareCall({ wallet: prepared.executor, chain: prepared.chain, network, call, speed: prepared.speed })
  const result = await executeSend(outer, { ...signerOptions, password: passwords[prepared.executor.id] }, { wait, record: false, log: false, signer: accounts.get(prepared.executor.id) })
  await addLog({
    action: 'safe.send',
    text: `Sent ${amountText(asset, prepared.value, prepared.chain)} from the Safe ${safe.name} ${safeAddress} to ${targetText(prepared.recipient)}${prepared.message ? ', with a message' : ''}, paid by ${walletLabel(prepared.executor)}${state.counterfactual ? ', deploying the Safe too' : ''}${result.status === null ? ' (not waited for)' : ''}`,
    wallets: [prepared.executor, ...prepared.signers],
    chain: prepared.chain,
    txHash: result.hash,
  })

  if (result.status === 'success') {
    if (state.counterfactual) await setSafeNetwork(safe.id, prepared.chain, { status: 'deployed', txHash: result.hash })
    await recordTransaction({
      txHash: result.hash,
      from: safeAddress,
      to: prepared.recipient.address,
      chainId: network.chainId,
      gasPrice: (outer.transaction.maxFeePerGas ?? 0n).toString(),
      ...(prepared.recipient.ensName ? { ensName: prepared.recipient.ensName } : {}),
      ...(prepared.message ? { message: prepared.message } : {}),
      ...(asset.kind === 'native'
        ? { type: 'native' as const, nativeValue: prepared.value.toString() }
        : asset.kind === 'erc20'
          ? { type: 'erc20' as const, tokenValue: prepared.value.toString(), tokenAddress: asset.token.address, tokenSymbol: asset.token.symbol, tokenDecimals: asset.token.decimals }
          : { type: 'erc721' as const, tokenAddress: getAddress(asset.contract), nftId: asset.tokenId.toString() }),
    })
  }
  return {
    ...result,
    mode: 'executed',
    safeTxHash,
    signers: prepared.signers.map((w) => getAddress(w.address)),
    executor: getAddress(prepared.executor.address),
    deployed: state.counterfactual && result.status === 'success',
  }
}

/** What a Safe send will do, after its description: who signs and pays, or who approves. */
export function safeSendReviewLines(prepared: PreparedSafeSend): string[] {
  const { state, chain } = prepared
  if (prepared.mode === 'execute') {
    return [
      `Signed by: ${prepared.signers.map((w) => walletLabel(w)).join(', ')} (${thresholdLabel(state.threshold, state.owners.length)})`,
      `Sent by: ${walletLabel(prepared.executor)}, who pays the network fee`,
      `         ${prepared.executor.address}`,
      ...(state.counterfactual ? [`This also deploys the Safe on ${chains[chain].name}.`] : []),
    ]
  }
  const here = prepared.signers.length
  return [
    `This device has ${here} of the ${state.threshold} signatures it needs, so this proposes it: ${here === 1 ? 'its signer approves' : 'each signer here approves'} it on-chain now.`,
    ...(prepared.deployment?.send
      ? [
          `First, ${walletLabel(prepared.executor)} deploys the Safe on ${chains[chain].name} (approvals need it there), paying up to ${maxFeeText(prepared.deployment.send)}.`,
          ...prepared.signers.map((w) => `${walletLabel(w)} approves it on-chain (its fee is worked out after the deployment)`),
          "An approval can't be withdrawn.",
        ]
      : prepared.approval
        ? approvalReviewLines(prepared.approval)
        : []),
    'Then send the link it prints to the other signers.',
  ]
}
