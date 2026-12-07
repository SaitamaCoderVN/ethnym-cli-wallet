// Clear signing (ERC-7730): what a contract call does, in words, for calls
// ethnym can't read itself, from the descriptions in the Ethereum
// Foundation's registry. Descriptions come only from the snapshot in
// src/data/clear-signing-registry.json (scripts/clear-signing-registry.ts),
// never from the network, so no one learns what is about to be signed.
//
// @ethereum-sourcify/clear-signing does the formatting, patched (patches/)
// so its decoder is strict. viem decodes each call too, and a call that isn't
// encoded the standard way isn't described at all: a description must match
// what the contract reads.
//
// Anyone can add a description to the registry, so each says who reviewed
// it: an ERC-8176 attestation from a reviewer on the trust list
// (settings-store.ts, Cyfrin unless changed), checked against the
// description's hash, and for withdrawal on Ethereum. Unreviewed ones are
// shown, and labeled. Tokens and NFTs on ethnym's lists get the library's
// standard ERC-20 and ERC-721 descriptions (approvals among them).

import type { Descriptor, DescriptorResolver, DisplayField, DisplayFieldGroup, DisplayModel, ExternalDataProvider, OffchainAttestation, TrustedTokens } from '@ethereum-sourcify/clear-signing'
import { z } from 'incur'
import { type AbiFunction, type Address, decodeFunctionData, encodeFunctionData, getAddress, type Hex, isAddress, parseAbiItem, toFunctionSelector } from 'viem'
import type { ClearLookups, UnreadCall } from './agent/describe'
import { clearKey } from './agent/describe'
import { customNfts, customTokens, knownNfts, knownTokens, lookupToken } from './assets'
import { type ChainName, chainList, chainNames, chains } from './chains'
import { loadContacts } from './contacts'
import { printable } from './message'
import { WalletError } from './errors'
import { connect, type Network } from './network'
import { report } from './progress'
import { loadSafes } from './safe/safes'
import { type Attester, loadSettings, trustedAttesters } from './settings-store'
import { walletLabel } from './wallet-meta'
import { loadWallets } from './wallets'

/**
 * How far a description can be trusted. reviewed: a reviewer on the trust list
 * attested it. standard: the library's ERC-20 or ERC-721 description, for a
 * token or NFT on ethnym's lists. unreviewed: from the registry, which takes
 * anyone's description, and no trusted reviewer attested it.
 */
export type ClearTrust = 'reviewed' | 'standard' | 'unreviewed'

/** One labeled value of a described call, as shown. */
export type ClearField = {
  label: string
  value: string
  /** The heading it's under, for a group of fields or one item of a list. */
  group?: string
  /** The full address behind a name. */
  address?: Address
  /** The token contract behind an amount. */
  token?: Address
  warning?: string
  /** A call this one makes, described in turn. */
  call?: ClearNested
}

/** A call made from inside another, as its description shows it. */
export type ClearNested = { to: Address | null; intent: string | null; sentence: string | null; fields: ClearField[]; warnings: string[] }

/** A call described: what it does, the values behind it, and who stands behind the description. */
export type ClearCall = {
  chainId: number
  to: Address
  /** The function, as the description names it: approve(address _spender, uint256 _value). */
  function: string
  /** Its arguments as viem decoded them, by name: numbers as decimal strings, addresses checksummed. */
  args: Record<string, unknown>
  intent: string | null
  /** The whole call in one sentence, when the description has one. */
  sentence: string | null
  fields: ClearField[]
  contract: { name: string | null; owner: string | null; url: string | null }
  trust: ClearTrust
  reviewedBy: Attester[]
  /** Where the description is, its ERC-8176 hash, and the registry commit it's from. Null for a standard one. */
  descriptor: { path: string; hash: Hex; commit: string } | null
  warnings: string[]
}

/** A call, described or not; when not, why. */
export type ClearResult = { described: ClearCall } | { described: null; why: string }

// ── The registry snapshot ────────────────────────────────────────────────────

const Json = z.custom<Descriptor>((value) => typeof value === 'object' && value !== null && !Array.isArray(value))
const Attestation = z.custom<OffchainAttestation>((value) => typeof value === 'object' && value !== null)
const Registry = z.object({
  commit: z.string(),
  calldataIndex: z.record(z.string(), z.string()),
  typedDataIndex: z.record(z.string(), z.record(z.string(), z.array(z.object({ path: z.string(), encodeTypeHashes: z.array(z.string()) })))),
  files: z.record(z.string(), Json),
  attestations: z.record(z.string(), Attestation),
})
type Registry = z.infer<typeof Registry>

let registry: Promise<Registry> | undefined
let library: Promise<typeof import('@ethereum-sourcify/clear-signing')> | undefined

/** The snapshot, read on first use: it's 2 MB, and most commands never need it. */
function loadRegistry(): Promise<Registry> {
  registry ??= import('../data/clear-signing-registry.json').then((m) => Registry.parse(m.default))
  return registry
}

function loadLibrary() {
  library ??= import('@ethereum-sourcify/clear-signing')
  return library
}

/** The registry commit the snapshot is from. */
export async function registryCommit(): Promise<string> {
  return (await loadRegistry()).commit
}

// ── Describing calls ─────────────────────────────────────────────────────────

/**
 * What ethnym knows, for one batch of descriptions: names for addresses
 * (wallets, contacts, Safes), its token and NFT lists, the trust list, and
 * connections, opened as needed and kept.
 */
type Session = {
  names: Map<string, string>
  attesters: Attester[]
  tokens: Map<number, Map<string, { name: string; symbol: string; decimals: number }>>
  nfts: Map<number, Map<string, string>>
  /** Tokens whose symbol was read from their own contract: not on ethnym's lists. */
  unlisted: Set<string>
  networks: Map<ChainName, Promise<Network>>
  /** Offline mode: no token details from contracts, and no withdrawal checks, so no review counts. */
  offline: boolean
  /** Whether a withdrawal check on Ethereum failed, during the current format. */
  revocationFailed: boolean
}

async function openSession(): Promise<Session> {
  const [wallets, contacts, safes, attesters, custom, customNftList, settings] = await Promise.all([
    loadWallets(),
    loadContacts(),
    loadSafes(),
    trustedAttesters(),
    customTokens(),
    customNfts(),
    loadSettings(),
  ])
  const names = new Map<string, string>()
  for (const contact of contacts) names.set(contact.address.toLowerCase(), contact.name)
  for (const safe of safes) names.set(safe.address.toLowerCase(), safe.name)
  for (const wallet of wallets) names.set(wallet.address.toLowerCase(), walletLabel(wallet))
  const tokens = new Map(chainList.map((c) => [c.id, new Map(knownTokens(c.id, custom).map((t) => [t.address.toLowerCase(), t]))]))
  const nfts = new Map(chainList.map((c) => [c.id, new Map(knownNfts(c.id, customNftList).map((n) => [n.address.toLowerCase(), n.name]))]))
  return { names, attesters, tokens, nfts, unlisted: new Set(), networks: new Map(), offline: settings.offlineMode, revocationFailed: false }
}

const chainNamed = (chainId: number): ChainName | undefined => chainNames.find((name) => chains[name].id === chainId)

function network(session: Session, chain: ChainName): Promise<Network> {
  let opened = session.networks.get(chain)
  if (!opened) {
    opened = connect(chain)
    session.networks.set(chain, opened)
  }
  return opened
}

/** Data the descriptions need, from ethnym: names only from this device, tokens from its lists or (labeled) their contracts. */
function dataProvider(session: Session): ExternalDataProvider {
  return {
    resolveLocalName: async (address) => {
      const name = session.names.get(address.toLowerCase())
      return name ? { name, typeMatch: true } : null
    },
    resolveToken: async (chainId, address) => {
      const listed = session.tokens.get(chainId)?.get(address.toLowerCase())
      if (listed) return { name: listed.name, symbol: listed.symbol, decimals: listed.decimals }
      const chain = chainNamed(chainId)
      if (!chain) return null
      try {
        const token = await lookupToken(chain, address)
        session.unlisted.add(address.toLowerCase())
        return { name: token.name, symbol: token.symbol, decimals: token.decimals }
      } catch {
        return null
      }
    },
    resolveNftCollectionName: async (chainId, address) => {
      const name = session.nfts.get(chainId)?.get(address.toLowerCase())
      return name ? { name } : null
    },
    resolveChainInfo: async (chainId) => {
      const chain = chainList.find((c) => c.id === chainId)
      return chain ? { name: chain.name, nativeCurrency: chain.nativeCurrency } : null
    },
    resolveBlockTimestamp: async (chainId, blockHeight) => {
      const chain = chainNamed(chainId)
      if (!chain) return null
      try {
        const { client } = await network(session, chain)
        return { timestamp: Number((await client.getBlock({ blockNumber: blockHeight })).timestamp) }
      } catch {
        return null
      }
    },
    // Only for ERC-8176: whether a reviewer withdrew an attestation, on EAS on Ethereum.
    chainClient: {
      call: async (chainId, request) => {
        try {
          const chain = chainNamed(chainId)
          if (!chain) throw new Error(`chain ${chainId} isn't one ethnym knows`)
          const { client } = await network(session, chain)
          if (!isAddress(request.to) || !/^0x[0-9a-fA-F]*$/.test(request.data)) throw new Error('not a call')
          const result = await client.call({ to: request.to, data: hexOf(request.data) })
          return result.data ?? '0x'
        } catch (error) {
          session.revocationFailed = true
          throw error
        }
      },
    },
  }
}

function hexOf(text: string): Hex {
  return `0x${text.slice(2)}`
}

function resolverOf(lib: typeof import('@ethereum-sourcify/clear-signing'), snapshot: Registry): DescriptorResolver {
  return {
    index: { calldataIndex: snapshot.calldataIndex, typedDataIndex: snapshot.typedDataIndex },
    fetchDescriptor: async (path) => {
      const descriptor = snapshot.files[path]
      if (!descriptor) throw new Error(`${path} isn't in ethnym's snapshot of the registry`)
      return structuredClone(descriptor)
    },
    fetchAttestation: async (path, attester) => snapshot.attestations[lib.attestationPathForDescriptor(path, attester)] ?? null,
  }
}

function trustedTokensOf(session: Session): TrustedTokens {
  const trusted: TrustedTokens = {}
  for (const [chainId, tokens] of session.tokens) trusted[chainId] = Object.fromEntries([...tokens.keys()].map((address) => [address, 'erc20' as const]))
  for (const [chainId, nfts] of session.nfts) Object.assign((trusted[chainId] ??= {}), Object.fromEntries([...nfts.keys()].map((address) => [address, 'erc721' as const])))
  return trusted
}

/**
 * Describes one call from its description in the registry snapshot (or the
 * standard one for a listed token), after decoding it strictly with viem.
 * Reads the network only for token details and the reviewers' withdrawals.
 */
export async function clearSign(call: UnreadCall, session?: Session): Promise<ClearResult> {
  const [lib, snapshot] = await Promise.all([loadLibrary(), loadRegistry()])
  const s = session ?? (await openSession())
  const to = getAddress(call.to)
  const resolver = resolverOf(lib, snapshot)
  const base = { type: 'custom' as const, resolver, trustedTokens: trustedTokensOf(s) }
  const path = snapshot.calldataIndex[`eip155:${call.chainId}:${to.toLowerCase()}`] ?? null

  const resolved = await lib.resolveCalldataDescriptor(call.chainId, to, base)
  if ('warning' in resolved) return { described: null, why: path ? `its description couldn't be read (${printable(resolved.warning.message)})` : 'no description for this contract' }

  const selector = call.data.slice(0, 10).toLowerCase()
  const signature = Object.keys(resolved.descriptor.display?.formats ?? {}).find((key) => functionOf(key) && toFunctionSelector(functionOf(key)!).toLowerCase() === selector)
  const fn = signature ? functionOf(signature) : undefined
  if (!signature || !fn) return { described: null, why: `the contract's description doesn't cover function ${selector}` }
  const decoded = strictDecode(fn, call.data)
  if ('problem' in decoded) return { described: null, why: decoded.problem }

  const tx = { chainId: call.chainId, to, data: call.data, value: call.value }
  const provider = dataProvider(s)
  const reviewedBy: Attester[] = []
  const unchecked: Attester[] = []
  const outdated: Attester[] = []
  const hash = hexOf(lib.computeDescriptorHash(resolved.descriptor))
  let model: DisplayModel | undefined
  if (path) {
    for (const attester of s.attesters) {
      const attestation = snapshot.attestations[lib.attestationPathForDescriptor(path, attester.address)]
      if (!attestation) continue
      // Only for the wording: the library checks the hash itself, and a review counts only if it passes.
      if (!JSON.stringify(attestation).toLowerCase().includes(hash.slice(2).toLowerCase())) {
        outdated.push(attester)
        continue
      }
      s.revocationFailed = false
      const attempt = await lib.format(tx, { externalDataProvider: provider, descriptorResolverOptions: { ...base, attestations: { trustedAttesters: [attester.address] } } })
      if (described(attempt) && !attempt.warnings?.some((w) => TRUST_FAILURES.has(w.code))) {
        reviewedBy.push(attester)
        model ??= attempt
      } else if (s.revocationFailed) {
        unchecked.push(attester)
      }
    }
  }
  model ??= await lib.format(tx, { externalDataProvider: provider, descriptorResolverOptions: base })
  if (!described(model)) return { described: null, why: whyNot(model) }

  const trust: ClearTrust = !path ? 'standard' : reviewedBy.length ? 'reviewed' : 'unreviewed'
  const warnings = (model.warnings ?? []).filter((w) => !QUIET.has(w.code)).map((w) => printable(w.message))
  if (decoded.extra > 0) warnings.push(`${decoded.extra} more bytes after the call's arguments, which the contract gets too`)
  for (const attester of outdated) warnings.push(`${attester.name} reviewed an earlier version of this description, and it has changed since, so the review doesn't cover it`)
  const why = s.offline ? 'offline mode is on' : "Ethereum couldn't be reached"
  for (const attester of unchecked) warnings.push(`${attester.name} reviewed this description, but ${why}, so ethnym couldn't check the review wasn't withdrawn: it counts as unreviewed`)
  return {
    described: {
      chainId: call.chainId,
      to,
      function: signature,
      args: Object.fromEntries(fn.inputs.map((input, i) => [input.name || `arg${i}`, plain(decoded.args[i])])),
      intent: intentOf(model.intent),
      sentence: model.interpolatedIntent ? printable(model.interpolatedIntent) : null,
      fields: fieldsOf(model.fields ?? [], s),
      contract: {
        name: textOrNull(model.metadata?.contractName),
        owner: textOrNull(model.metadata?.owner),
        url: textOrNull(model.metadata?.info?.url),
      },
      trust,
      reviewedBy,
      descriptor: path ? { path, hash, commit: snapshot.commit } : null,
      warnings,
    },
  }
}

/** Warnings that mean a reviewer's attestation didn't hold. */
const TRUST_FAILURES = new Set(['NO_TRUSTED_ATTESTATION', 'ATTESTATION_OPTIONS_INCOMPLETE', 'DESCRIPTOR_FETCH_ERROR'])
/** Warnings not worth a line: an address without a name (the address shows in full), a sentence that couldn't be built (the fields show). */
const QUIET = new Set(['UNKNOWN_ADDRESS', 'INTERPOLATION_ERROR', 'BATCH_INTERPOLATION_INCOMPLETE'])

function described(model: DisplayModel): boolean {
  return !model.rawCalldataFallback && (model.intent !== undefined || (model.fields?.length ?? 0) > 0)
}

function whyNot(model: DisplayModel): string {
  const warning = model.warnings?.[0]
  if (!warning) return "its description didn't produce anything to show"
  if (warning.code === 'CALLDATA_DECODE_ERROR' || warning.code === 'CALLDATA_TOO_SHORT') return "its data doesn't decode the way its description says"
  return printable(warning.message)
}

const signatures = new Map<string, AbiFunction | null>()

/** A description's format key as a function viem can decode with: "approve(address _spender, uint256 _value)". */
function functionOf(signature: string): AbiFunction | undefined {
  if (!signatures.has(signature)) {
    let fn: AbiFunction | null = null
    try {
      const item = parseAbiItem(`function ${signature}`)
      if (item.type === 'function') fn = item
    } catch {}
    signatures.set(signature, fn)
  }
  return signatures.get(signature) ?? undefined
}

/**
 * The call's arguments, if its data is the standard encoding of them: viem
 * decodes it, encodes the result again, and the two must match. Bytes after
 * the arguments are allowed, and counted.
 */
function strictDecode(fn: AbiFunction, data: Hex): { args: readonly unknown[]; extra: number } | { problem: string } {
  const problem = `its data isn't the standard encoding of ${fn.name}, so no description could be sure to match what the contract reads`
  try {
    const { args } = decodeFunctionData({ abi: [fn], data })
    const canonical = encodeFunctionData({ abi: [fn], functionName: fn.name, args })
    if (!data.toLowerCase().startsWith(canonical.toLowerCase())) return { problem }
    return { args, extra: (data.length - canonical.length) / 2 }
  } catch {
    return { problem }
  }
}

/** A decoded value as JSON: integers as decimal strings (viem gives small ones as numbers), addresses checksummed. */
function plain(value: unknown): unknown {
  if (typeof value === 'bigint' || typeof value === 'number') return value.toString()
  if (typeof value === 'string' && isAddress(value, { strict: false }) && value.length === 42) return getAddress(value)
  if (Array.isArray(value)) return value.map(plain)
  if (value && typeof value === 'object') return Object.fromEntries(Object.entries(value).map(([key, v]) => [key, plain(v)]))
  return value
}

function textOrNull(text: string | undefined): string | null {
  return text ? printable(text) : null
}

function intentOf(intent: DisplayModel['intent']): string | null {
  if (intent === undefined) return null
  return printable(typeof intent === 'string' ? intent : Object.entries(intent).map(([key, value]) => `${key}: ${value}`).join(', '))
}

function fieldsOf(fields: (DisplayField | DisplayFieldGroup)[], session: Session, group?: string): ClearField[] {
  return fields.flatMap((field) => {
    if ('fields' in field) {
      const heading = field.label ? printable(field.label) : group
      const inner = fieldsOf(field.fields, session, heading)
      if (field.warning && field.warning.code !== 'EMPTY_ARRAY') inner.push({ label: heading ?? 'Group', value: '', warning: printable(field.warning.message) })
      return inner
    }
    return [fieldOf(field, session, field.separator ? printable(field.separator) : group)]
  })
}

function fieldOf(field: DisplayField, session: Session, group?: string): ClearField {
  const out: ClearField = { label: printable(field.label), value: printable(field.value) }
  if (group) out.group = group
  if (field.rawAddress && isAddress(field.rawAddress, { strict: false })) out.address = getAddress(field.rawAddress)
  if (field.tokenAddress && isAddress(field.tokenAddress, { strict: false })) out.token = getAddress(field.tokenAddress)
  const warnings: string[] = []
  if (field.warning && !QUIET.has(field.warning.code)) {
    warnings.push(field.warning.code === 'UNKNOWN_TOKEN' ? "ethnym couldn't read this token, so the amount is in its smallest units" : printable(field.warning.message))
  }
  if (out.token && session.unlisted.has(out.token.toLowerCase())) warnings.push(`the symbol comes from the token contract ${out.token} itself, which isn't on ethnym's token list: anyone can name a token anything`)
  if (warnings.length) out.warning = warnings.join('; ')
  if (field.embeddedCalldata) {
    const inner = field.embeddedCalldata
    out.call = {
      to: inner.callee && isAddress(inner.callee, { strict: false }) ? getAddress(inner.callee) : null,
      intent: intentOf(inner.display.intent),
      sentence: inner.display.interpolatedIntent ? printable(inner.display.interpolatedIntent) : null,
      fields: fieldsOf(inner.display.fields ?? [], session),
      warnings: (inner.display.warnings ?? []).filter((w) => !QUIET.has(w.code)).map((w) => printable(w.message)),
    }
  }
  return out
}

// ── In words ─────────────────────────────────────────────────────────────────

/** A described call as description lines, the way the agent's dialog and the review screens show calls. */
export function clearLines(call: ClearCall): string[] {
  const { name, owner } = call.contract
  const about = [name, owner && owner !== name ? owner : null].filter(Boolean).join(', ')
  const lines = [`Contract call to: ${call.to}${about ? ` (${about})` : ''}`, `What it does: ${call.sentence ?? call.intent ?? call.function}`, ...fieldLines(call.fields, '  ')]
  const reviewers = call.reviewedBy.map((a) => `${a.name} (${a.address})`).join(' and ')
  if (call.trust === 'reviewed') lines.push(`Description: from the clear-signing registry, reviewed by ${reviewers}`)
  else if (call.trust === 'standard') lines.push('Description: the standard one for a token or NFT on ethnym\'s lists')
  else lines.push('WARNING: unreviewed description: anyone can add one to the clear-signing registry, and no reviewer you trust checked this one')
  lines.push(...call.warnings.map((w) => `WARNING: ${w}`))
  return lines
}

function fieldLines(fields: ClearField[], indent: string): string[] {
  const lines: string[] = []
  let group: string | undefined
  for (const field of fields) {
    if (field.group !== group) {
      group = field.group
      if (group) lines.push(`${indent}${group}:`)
    }
    const pad = group ? `${indent}  ` : indent
    const address = field.address && !field.value.includes(field.address) ? ` (${field.address})` : ''
    lines.push(`${pad}${field.label}: ${field.value}${address}`)
    if (field.warning) lines.push(`${pad}  WARNING: ${field.warning}`)
    if (field.call) {
      const { to, sentence, intent } = field.call
      if (to) lines.push(`${pad}  Calls: ${to}`)
      if (sentence ?? intent) lines.push(`${pad}  What that does: ${sentence ?? intent}`)
      lines.push(...fieldLines(field.call.fields, `${pad}    `), ...field.call.warnings.map((w) => `${pad}  WARNING: ${w}`))
    }
  }
  return lines
}

/** A call that couldn't be described, as lines: what's known, and why not. */
export function unreadLines(call: UnreadCall, why: string): string[] {
  return [`Contract call to: ${getAddress(call.to)}`, `Data: ${call.data.slice(0, 10)}… (${(call.data.length - 2) / 2} bytes)`, `Not described: ${why}`]
}

/**
 * Describes with clear signing: `describe` runs once to collect the calls
 * ethnym can't read itself, they're looked up, and it runs again with their
 * descriptions. A lookup that takes longer than `timeoutMs` is left out.
 */
export async function withClearSigning<T>(describe: (clear: ClearLookups) => T, { timeoutMs = 10_000 }: { timeoutMs?: number } = {}): Promise<T> {
  const clear: ClearLookups = { found: new Map(), wanted: new Map() }
  const first = describe(clear)
  if (clear.wanted.size === 0) return first
  let timer: ReturnType<typeof setTimeout> | undefined
  const late = new Promise<'late'>((resolve) => {
    timer = setTimeout(() => resolve('late'), timeoutMs)
  })
  try {
    report('Looking up what the contract call does…')
    const session = await openSession()
    const lookups = [...clear.wanted].map(async ([key, call]) => {
      const result = await clearSign(call, session).catch((error: unknown): ClearResult => ({ described: null, why: `looking it up failed (${printable(error instanceof Error ? error.message : String(error))})` }))
      clear.found.set(key, result.described ? clearLines(result.described) : unreadLines(call, result.why))
    })
    if ((await Promise.race([Promise.all(lookups), late])) === 'late') {
      for (const [key, call] of clear.wanted) if (!clear.found.has(key)) clear.found.set(key, unreadLines(call, `looking up a description took longer than ${timeoutMs / 1000} seconds`))
    }
  } finally {
    clearTimeout(timer)
  }
  return describe({ found: clear.found, wanted: new Map() })
}

/** clearKey for a call: how ClearLookups finds its description. */
export { clearKey }

/**
 * `ethnym decode`: what a call to a contract would do, by its description in
 * the registry snapshot, without sending anything. The result, and the lines
 * a review screen would show for it.
 */
export async function decodeCall(chain: ChainName, to: string, data: string, value = '0'): Promise<{ result: ClearResult; lines: string[] }> {
  if (!isAddress(to, { strict: false })) throw new WalletError('INVALID_INPUT', `${to} isn't a contract address`, { hint: 'Give the 0x… address the call goes to.' })
  const hex = data.trim()
  if (!/^0x(?:[0-9a-fA-F]{2})*$/.test(hex)) throw new WalletError('INVALID_INPUT', "The call's data must be 0x and then hex, two digits a byte")
  if (hex.length < 10) throw new WalletError('INVALID_INPUT', 'The data is shorter than a function selector (4 bytes), so it calls no function', { hint: 'A plain ETH send has no data to decode.' })
  if (!/^\d+$/.test(value)) throw new WalletError('INVALID_INPUT', '--value is in wei: a whole number, like 1000000000000000000 for 1 ETH')
  const call: UnreadCall = { chainId: chains[chain].id, to: getAddress(to), data: hexOf(hex), value: BigInt(value) }
  report('Looking up what the contract call does…')
  const result = await clearSign(call)
  return { result, lines: result.described ? clearLines(result.described) : unreadLines(call, result.why) }
}
