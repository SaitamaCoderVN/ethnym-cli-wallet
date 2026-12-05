import { type Address, getAddress, type Hex, isAddressEqual, type LocalAccount, type SignedAuthorization, type TransactionSerializable, type TransactionSerializableEIP1559, zeroAddress } from 'viem'
import { WalletError } from './errors'

// The contracts ethnym delegates accounts to (EIP-7702). A delegated account
// keeps its address and its key, and runs the contract's code when called: so
// the contract decides what the account can do, and ethnym signs delegations
// to these three only (the agent refuses any other). Each is deployed at the
// same address on every chain ethnym supports, checked on-chain. Plain data
// and signing rules, with no network: the agent's describer imports it.

/** What delegating does, for the UI and help. */
export const DELEGATION_ABOUT =
  "Delegating (EIP-7702) makes an account run a contract's code, on one chain. It keeps its address, its funds and its key, and the key can change or remove the delegation at any time."

export type DelegateId = 'simple7702' | 'calibur' | 'ambire'

export type Delegate = {
  id: DelegateId
  name: string
  /** Who wrote it. */
  by: string
  address: Address
  /** One line: what it's for. */
  summary: string
  /** What it can do, who can use it, what it stores in the account, audits and license. */
  details: string[]
  /** Another wallet can submit, and pay the gas for, a batch this account signed. */
  sponsored: boolean
  source: string
}

export const DELEGATES: readonly Delegate[] = [
  {
    id: 'simple7702',
    name: 'Simple7702Account',
    by: "the Ethereum Foundation's account-abstraction team",
    address: '0xa46cc63eBF4Bd77888AA327837d20b23A63a56B5',
    summary: 'The leanest: several calls in one transaction, sent and paid for by this account.',
    details: [
      "Only the account's own key can use it: in a transaction to itself, or in an ERC-4337 operation it signed (EntryPoint v0.9).",
      'Another wallet can pay its gas only through an ERC-4337 bundler and paymaster.',
      'About 70 lines, with no owner, no upgrades and no storage: removing it leaves nothing behind.',
      'This is v0.9, audited by Cantina (Spearbit audited v0.8). MIT license.',
    ],
    sponsored: false,
    source: 'https://github.com/eth-infinitism/account-abstraction/blob/develop/contracts/accounts/Simple7702Account.sol',
  },
  {
    id: 'calibur',
    name: 'Calibur',
    by: 'Uniswap Labs',
    address: '0x000000005c84F8Fd50b21CAC312528A64437030e',
    summary: 'Several calls in one transaction, which another wallet you name can send and pay for.',
    details: [
      'A signed batch (ERC-7821) can name the one wallet allowed to send it and when it expires: that wallet pays the gas, and can neither change the batch nor send it late.',
      "It can hold more keys, such as passkeys, each with its own expiry. ethnym doesn't add any.",
      'No owner and no upgrades. It keeps its nonces, and any added keys, in the account’s storage.',
      'ERC-4337 EntryPoint v0.8. Audited by OpenZeppelin and Cantina; the deployed v1.1.0 is newer than the audited code. MIT license.',
    ],
    sponsored: true,
    source: 'https://github.com/Uniswap/calibur',
  },
  {
    id: 'ambire',
    name: 'AmbireAccount7702',
    by: 'Ambire',
    address: '0x5A7FC11397E9a8AD41BF10bf13F22B0a63f96f6d',
    summary: 'Several calls in one transaction, which any wallet can send and pay for.',
    details: [
      "The account the Ambire wallet uses. A signed batch doesn't name who sends it or expire: whoever sends it pays the gas, and its nonce stops it running twice.",
      "It can hold more signers. ethnym doesn't add any.",
      'No owner and no upgrades. It keeps its nonce, and any added signers, in the account’s storage.',
      'ERC-4337 EntryPoint v0.7. AGPL-3.0 license.',
    ],
    sponsored: true,
    source: 'https://github.com/AmbireTech/ambire-common/blob/v2/contracts/AmbireAccount7702.sol',
  },
]

/** The delegate at `address`, if it's one of ethnym's. */
export function delegateAt(address: Address): Delegate | undefined {
  return DELEGATES.find((d) => isAddressEqual(d.address, address))
}

/** What an address is on a chain: a plain account, an account delegating to a contract, or a contract. */
export type DelegationState =
  | { kind: 'none' }
  | { kind: 'delegated'; contract: Address; delegate: Delegate | null }
  | { kind: 'contract' }

/** An address's code read as a delegation: EIP-7702's 0xef0100 followed by the contract's address. */
export function parseDelegation(code: Hex | undefined): DelegationState {
  if (!code || code === '0x') return { kind: 'none' }
  const hex = code.toLowerCase()
  if (hex.startsWith('0xef0100') && hex.length === 48) {
    const contract = getAddress(`0x${hex.slice(8)}`)
    return { kind: 'delegated', contract, delegate: delegateAt(contract) ?? null }
  }
  return { kind: 'contract' }
}

/** A delegate's name and maker: "Calibur by Uniswap Labs". */
export function delegateName(delegate: Delegate): string {
  return `${delegate.name} by ${delegate.by}`
}

/** "Calibur by Uniswap Labs, 0x…": a delegate, or the zero address (no delegation), or another contract. */
export function delegateText(address: Address): string {
  if (isAddressEqual(address, zeroAddress)) return 'no delegation (removed)'
  const delegate = delegateAt(address)
  return delegate ? `${delegateName(delegate)}, ${delegate.address}` : `an unknown contract, ${getAddress(address)}`
}

// ── Signing ──────────────────────────────────────────────────────────────────
// An account changes its own delegation: a transaction to itself, with no
// value and no data, carrying an authorization for that transaction's chain
// whose nonce is the next one (the transaction's own comes first). Nothing
// else is signed, so the authorization can't be used anywhere else.

/** Why ethnym won't sign an authorization: another contract, or every chain. Empty when it will. */
export function authorizationProblems(contract: Address, chainId: number): string[] {
  const problems: string[] = []
  if (!isAddressEqual(contract, zeroAddress) && !delegateAt(contract)) {
    problems.push(`${getAddress(contract)} isn't one of ethnym's delegation contracts (${DELEGATES.map((d) => d.name).join(', ')})`)
  }
  if (!chainId) problems.push('it must name one chain')
  return problems
}

/**
 * Signs an authorization on its own, for another wallet's transaction to
 * carry (the gas station's): one of ethnym's contracts (or the zero address,
 * to remove the delegation), one chain, at the account's current nonce.
 */
export async function signAuthorizationWith(account: LocalAccount, authorization: { contract: Address; chainId: number; nonce: number }): Promise<SignedAuthorization> {
  const problems = authorizationProblems(authorization.contract, authorization.chainId)
  if (problems.length) throw new WalletError('UNSAFE_TRANSACTION', `ethnym won't sign this authorization: ${problems.join('; ')}`)
  if (!account.signAuthorization) throw new WalletError('UNSUPPORTED_WALLET', "This key can't sign an EIP-7702 authorization")
  return account.signAuthorization({ address: getAddress(authorization.contract), chainId: authorization.chainId, nonce: authorization.nonce })
}

/** Why ethnym won't sign this delegation. Empty when it will. */
export function delegationProblems(account: Address, transaction: TransactionSerializable, contract: Address): string[] {
  const problems: string[] = []
  if (!isAddressEqual(contract, zeroAddress) && !delegateAt(contract)) {
    problems.push(`${getAddress(contract)} isn't one of ethnym's delegation contracts (${DELEGATES.map((d) => d.name).join(', ')})`)
  }
  if (transaction.type !== 'eip1559') problems.push('it must be an EIP-1559 transaction, to which the authorization is added')
  if (!transaction.chainId) problems.push('it must name one chain')
  if (transaction.nonce === undefined) problems.push('it must give its nonce')
  if (!transaction.to || !isAddressEqual(transaction.to, account)) problems.push('it must be a transaction from the account to itself')
  if ((transaction.value ?? 0n) !== 0n) problems.push('it must not send anything')
  if (transaction.data && transaction.data !== '0x') problems.push('it must not call anything')
  return problems
}

/** Not a real signature: for describing a delegation, and estimating its gas, before it's signed. */
export const PLACEHOLDER_SIGNATURE = { r: `0x${'1'.padStart(64, '0')}`, s: `0x${'1'.padStart(64, '0')}`, yParity: 0 } as const

/** The authorization a delegation transaction carries: its chain, and the nonce after its own. */
export function delegationAuthorization(transaction: { chainId: number; nonce: number }, contract: Address) {
  return { address: getAddress(contract), chainId: transaction.chainId, nonce: transaction.nonce + 1 }
}

/** The delegation transaction with a placeholder authorization, for describing it before it's signed. */
export function unsignedDelegation(transaction: TransactionSerializableEIP1559 & { chainId: number; nonce: number }, contract: Address): TransactionSerializable {
  return { ...transaction, type: 'eip7702', authorizationList: [{ ...delegationAuthorization(transaction, contract), ...PLACEHOLDER_SIGNATURE }] }
}

/**
 * Signs a delegation with a key: the authorization, then the transaction
 * carrying it. Checks it first, the same way for the agent and for a password.
 */
export async function signDelegationWith(account: LocalAccount, transaction: TransactionSerializable, contract: Address): Promise<Hex> {
  const problems = delegationProblems(account.address, transaction, contract)
  if (problems.length || !transaction.chainId || transaction.nonce === undefined) {
    throw new WalletError('UNSAFE_TRANSACTION', `ethnym won't sign this delegation: ${problems.join('; ')}`)
  }
  if (!account.signAuthorization) throw new WalletError('UNSUPPORTED_WALLET', "This key can't sign an EIP-7702 authorization")
  const authorization = await account.signAuthorization(delegationAuthorization({ chainId: transaction.chainId, nonce: transaction.nonce }, contract))
  return account.signTransaction({ ...(transaction as TransactionSerializableEIP1559), type: 'eip7702', authorizationList: [authorization] })
}
