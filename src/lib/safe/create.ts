import { type Address, getAddress, isAddressEqual } from 'viem'
import type { SafeRecord, SafeSetup } from '@/types/safe'
import type { Wallet } from '@/types/wallet'
import { logActivity } from '../activity-log'
import { type ChainName, chains } from '../chains'
import { WalletError } from '../errors'
import { connect, type Network, resolveTarget, rpc, type Target } from '../network'
import { report } from '../progress'
import { walletLabel } from '../wallet-meta'
import { executeSend, findNamed, type PreparedSend, prepareCall, type SendResult, type Speed } from '../send'
import { loadSettings } from '../settings-store'
import type { SignerOptions } from '../signer'
import { addSafe, findSafe, loadSafes, setSafeNetwork } from './safes'
import { newSafeSetup, predictSafeAddress, safeDeploymentCall } from './setup'
import { readSafeState, type SafeState, verifySafeContracts } from './state'

// Creating Safes as Safe{Wallet} does: pick networks, signers and a threshold;
// the salt nonce is the first one whose address is free on every network;
// show the address on each network before anything is saved. Creating only
// reserves the address ("pay later"): a Safe is deployed on a network when its
// first transaction there runs, or with `safe deploy`.

/** How many salt nonces to try before giving up on finding a free address. */
const MAX_SALT_TRIES = 100

export type SafePlanNetwork = {
  chain: ChainName
  chainId: number
  address: Address
  /** available: nothing there yet. deployed: this exact Safe already exists. unchecked: offline. */
  status: 'available' | 'deployed' | 'unchecked'
}

export type SafePlan = {
  setup: SafeSetup
  address: Address
  owners: Target[]
  threshold: number
  saltNonce: bigint
  networks: SafePlanNetwork[]
}

export type SafePlanInput = {
  /** Addresses, ENS names, wallet labels or contact names. */
  owners: string[]
  threshold: number
  chains: ChainName[]
  /** A fixed salt nonce. Otherwise the first one free on every network, from 0. */
  saltNonce?: bigint | undefined
  /** An RPC per chain, instead of the configured ones. */
  rpcUrls?: Partial<Record<ChainName, string>> | undefined
}

/**
 * Works out a new Safe and its address on each network, without saving or
 * sending anything. Online, it checks Safe's contracts are on every network
 * with the expected code, and that nothing is deployed at the address yet.
 */
export async function planSafe(input: SafePlanInput): Promise<SafePlan> {
  const networksWanted = [...new Set(input.chains)]
  if (!networksWanted.length) throw new WalletError('INVALID_INPUT', 'Pick at least one network')
  const owners: Target[] = []
  for (const owner of input.owners.map((o) => o.trim()).filter(Boolean)) {
    report(`Looking up ${owner}…`)
    owners.push(await resolveTarget(owner, { findWallet: findNamed }))
  }
  const threshold = input.threshold
  const fixed = input.saltNonce
  // Validates owners and threshold before anything touches the network.
  let setup = newSafeSetup({ owners: owners.map((o) => o.address), threshold, saltNonce: fixed ?? 0n })

  if ((await loadSettings()).offlineMode) {
    const address = predictSafeAddress(setup)
    return { setup, address, owners, threshold, saltNonce: BigInt(setup.saltNonce), networks: networksWanted.map((chain) => ({ chain, chainId: chains[chain].id, address, status: 'unchecked' })) }
  }

  const networks: Network[] = await Promise.all(networksWanted.map((chain) => connect(chain, input.rpcUrls?.[chain])))
  for (const network of networks) await verifySafeContracts(network)

  const saved = (await loadSafes()).map((s) => s.address.toLowerCase())
  const deployedOn = async (address: Address) =>
    (await Promise.all(networks.map(async (n) => ((await rpc(() => n.client.getCode({ address }))) ?? '0x') !== '0x'))).map((d, i) => (d ? networks[i]!.chain : undefined))

  if (fixed === undefined) {
    report('Finding an address that is free on every network…')
    for (let tries = 0; ; tries++) {
      const address = predictSafeAddress(setup)
      const taken = saved.includes(address.toLowerCase()) || (await deployedOn(address)).some(Boolean)
      if (!taken) break
      if (tries >= MAX_SALT_TRIES) throw new WalletError('INVALID_INPUT', `No free address in ${MAX_SALT_TRIES} salt nonces`, { hint: 'Pass --salt-nonce.' })
      setup = { ...setup, saltNonce: (BigInt(setup.saltNonce) + 1n).toString() }
    }
  }
  const address = predictSafeAddress(setup)
  const deployed = await deployedOn(address)
  return {
    setup,
    address,
    owners,
    threshold,
    saltNonce: BigInt(setup.saltNonce),
    networks: networks.map((n, i) => ({ chain: n.chain, chainId: n.chainId, address, status: deployed[i] ? 'deployed' : 'available' })),
  }
}

/** Saves a planned Safe. Its address is reserved on every planned network until it's deployed there. */
export async function createSafe(plan: SafePlan, name: string): Promise<SafeRecord> {
  const existing = plan.networks.find((n) => n.status === 'deployed')
  if (existing) {
    throw new WalletError('DUPLICATE', `This Safe already exists at ${plan.address} on ${existing.chain}`, {
      hint: `Add it with \`ethnym safe import ${plan.address}\`, or pick another salt nonce.`,
    })
  }
  const safe = await addSafe({ name, address: plan.address, setup: plan.setup, networks: Object.fromEntries(plan.networks.map((n) => [n.chain, { status: 'counterfactual' as const }])) })
  const { owners, threshold } = plan.setup
  await logActivity({
    action: 'safe.create',
    text: `Created the Safe ${safe.name}: ${safe.address}, ${threshold} of ${owners.length} signers (${owners.join(', ')}), for ${plan.networks.map((n) => n.chain).join(', ')}`,
  })
  return safe
}

/** What deploying needs: the Safe's address and setup, from a saved Safe or a plan. */
export type DeployableSafe = { name: string; address: string; setup: SafeSetup | null }

export type PreparedDeployment = { address: Address; chain: ChainName; send: PreparedSend | null }

/**
 * Prepares deploying a Safe on a network, paid by `payer`: `send` is null when
 * it's already deployed there. Works for any network, not only the ones it was
 * created for, since the address only depends on the setup.
 */
export async function prepareSafeDeployment({
  safe,
  chain,
  payer,
  speed,
  rpcUrl,
}: {
  safe: DeployableSafe
  chain: ChainName
  payer: Wallet
  speed?: Speed | undefined
  rpcUrl?: string | undefined
}): Promise<PreparedDeployment> {
  const setup = deployableSetup(safe)
  const network = await connect(chain, rpcUrl)
  await verifySafeContracts(network)
  const address = getAddress(safe.address)
  const state = await readSafeState(network, address)
  if (state.deployed) return { address, chain, send: null }
  return { address, chain, send: await prepareCall({ wallet: payer, chain, network, call: safeDeploymentCall(setup), speed }) }
}

/** Sends a prepared deployment and checks the Safe is there. Null when it already was. */
export async function executeSafeDeployment(prepared: PreparedDeployment, signerOptions: SignerOptions = {}): Promise<SendResult | null> {
  if (!prepared.send) return null
  const result = await executeSend(prepared.send, signerOptions, { wait: true, record: false, log: false })
  const state = await readSafeState(prepared.send.network!, prepared.address)
  if (!state.deployed) throw new WalletError('TX_REVERTED', `The deployment was mined, but no Safe is at ${prepared.address}`)
  await logActivity({
    action: 'safe.deploy',
    text: `Deployed the Safe ${prepared.address} on ${prepared.chain}, paid by ${walletLabel(prepared.send.wallet)}`,
    wallets: [prepared.send.wallet],
    chain: prepared.chain,
    txHash: result.hash,
  })
  return result
}

/** Deploys a saved Safe on a network and records it. */
export async function deploySavedSafe(
  safe: SafeRecord,
  prepared: PreparedDeployment,
  signerOptions: SignerOptions = {},
): Promise<{ safe: SafeRecord; result: SendResult | null }> {
  const result = await executeSafeDeployment(prepared, signerOptions)
  const updated = await setSafeNetwork(safe.id, prepared.chain, { status: 'deployed', ...(result ? { txHash: result.hash } : safe.networks[prepared.chain]?.txHash ? { txHash: safe.networks[prepared.chain]!.txHash } : {}) })
  return { safe: updated, result }
}

/** The setup to deploy a saved Safe with, checked to still give its address. */
export function deployableSetup(safe: DeployableSafe): SafeSetup {
  if (!safe.setup) {
    throw new WalletError('SAFE_UNSUPPORTED', `${safe.name} was imported by address, so its setup isn't known and it can't be deployed on another network`)
  }
  if (!isAddressEqual(predictSafeAddress(safe.setup), safe.address as Address)) {
    throw new WalletError('SAFE_UNSUPPORTED', `${safe.name}'s saved setup doesn't give its address ${safe.address}`)
  }
  return safe.setup
}

/**
 * Adds a Safe that already exists, by address: it's looked up on each network
 * and saved with the networks it's deployed on. Its setup isn't known, so it
 * can't be deployed on other networks from here.
 */
export async function importSafe({
  address,
  name,
  chains: wanted,
  rpcUrls,
}: {
  address: string
  name: string
  chains: ChainName[]
  rpcUrls?: Partial<Record<ChainName, string>> | undefined
}): Promise<{ safe: SafeRecord; states: (SafeState & { chain: ChainName })[] }> {
  const target = getAddress((await resolveTarget(address)).address)
  const states: (SafeState & { chain: ChainName })[] = []
  for (const chain of [...new Set(wanted)]) {
    const network = await connect(chain, rpcUrls?.[chain])
    states.push({ ...(await readSafeState(network, target)), chain })
  }
  const found = states.filter((s) => s.deployed)
  if (!found.length) {
    throw new WalletError('NOT_FOUND', `No Safe at ${target} on ${wanted.join(', ')}`, { hint: 'Check the address, or pass the networks it is on with --chain.' })
  }
  const safe = await addSafe({ name, address: target, setup: null, networks: Object.fromEntries(found.map((s) => [s.chain, { status: 'deployed' as const }])) })
  await logActivity({ action: 'safe.import', text: `Added the existing Safe ${safe.name}: ${safe.address}, on ${found.map((s) => s.chain).join(', ')}` })
  return { safe, states }
}

/** A saved Safe's state on a network: read from the chain when deployed, else its setup's owners and threshold. */
export async function safeOnNetwork(safe: SafeRecord, network: Network): Promise<SafeState & { counterfactual: boolean }> {
  const state = await readSafeState(network, safe.address as Address)
  if (state.deployed) return { ...state, counterfactual: false }
  const setup = deployableSetup(safe)
  await verifySafeContracts(network)
  return {
    ...state,
    version: setup.version as SafeState['version'],
    owners: setup.owners.map((o) => getAddress(o)),
    threshold: setup.threshold,
    nonce: 0n,
    counterfactual: true,
  }
}

export { findSafe }

/** "2 out of 3 signers", as Safe{Wallet} says it. */
export function thresholdLabel(threshold: number, owners: number): string {
  return `${threshold} out of ${owners} signer${owners === 1 ? '' : 's'}`
}

/** Safe{Wallet}'s warnings about a threshold: 1 out of n, and n out of n. */
export function thresholdWarnings(threshold: number, owners: number): string[] {
  const warnings: string[] = []
  if (threshold === 1) {
    warnings.push(`1 out of ${owners}: one lost or stolen key is enough to lose the Safe. A threshold above 1 protects against that.`)
  }
  if (owners > 1 && threshold === owners) {
    warnings.push(`${owners} out of ${owners}: if one signer loses their key, the Safe is stuck. A threshold below ${owners} leaves room to replace a signer.`)
  }
  return warnings
}

const STATUS_TEXT: Record<SafePlanNetwork['status'], string> = {
  available: 'available',
  deployed: 'already deployed',
  unchecked: 'not checked (offline)',
}

/**
 * A plan in words, for the review before creating: every signer and the
 * address on every network, in full. Labels and addresses go on separate
 * lines, so a 42-character address never wraps in a narrow panel.
 */
export function planSummary(plan: SafePlan, name?: string): string[] {
  const same = plan.networks.every((n) => isAddressEqual(n.address, plan.address))
  return [
    ...(name ? [`New Safe account: ${name}`] : []),
    `Safe v${plan.setup.version} · ${thresholdLabel(plan.threshold, plan.owners.length)}`,
    'Signers',
    ...plan.owners.flatMap((o) => {
      const label = o.walletLabel ?? o.ensName
      return label ? [`- ${label}`, `  ${o.address}`] : [`- ${o.address}`]
    }),
    `Address on each network (salt nonce ${plan.saltNonce})`,
    ...plan.networks.flatMap((n) => [`- ${chains[n.chain].name}, ${STATUS_TEXT[n.status]}`, `  ${n.address}`]),
    same ? (plan.networks.length === 1 ? 'The same address on any other network, too.' : `The same address on all ${plan.networks.length} networks.`) : 'WARNING: the addresses differ between networks.',
  ]
}
