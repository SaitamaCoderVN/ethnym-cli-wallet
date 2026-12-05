/**
 * How a Safe was set up: everything that goes into its address, so it can be
 * deployed at the same address on any network. Numbers are decimal strings.
 */
export type SafeSetup = {
  /** The Safe contracts' version, e.g. "1.5.0". */
  version: string
  /** The SafeProxyFactory that creates it. */
  factory: string
  /** The singleton passed to the factory. SafeToL2Setup swaps in the L2 one off Ethereum mainnet. */
  singleton: string
  owners: string[]
  threshold: number
  /** What setup() delegatecalls: SafeToL2Setup, with `data` = setupToL2(the L2 singleton). */
  to: string
  data: string
  fallbackHandler: string
  paymentToken: string
  payment: string
  paymentReceiver: string
  saltNonce: string
}

/** A Safe on one network: reserved at its address (not deployed yet), or deployed. */
export type SafeNetwork = {
  status: 'counterfactual' | 'deployed'
  /** The transaction that deployed it, when ethnym did. */
  txHash?: string
}

/** A Safe account ethnym knows about, in the "safes" document. */
export type SafeRecord = {
  id: string
  name: string
  address: string
  /** Null for a Safe imported by address: its setup isn't known, so it can't be deployed elsewhere. */
  setup: SafeSetup | null
  /** By chain name (ethereum, base, …). */
  networks: Record<string, SafeNetwork>
  createdAt: number
}

/**
 * A Safe transaction waiting for its signers, in the "safe-proposals" document. Signers
 * approve it on-chain, and each approval carries the whole transaction, so any
 * approval's transaction hash finds it again.
 */
export type SafeProposalRecord = {
  id: string
  /** Chain name (ethereum, base, …). */
  chain: string
  safe: string
  safeTxHash: string
  /** The Safe transaction, as SafeTxJson: numbers as decimal strings. */
  tx: {
    to: string
    value: string
    data: string
    operation: number
    safeTxGas: string
    baseGas: string
    gasPrice: string
    gasToken: string
    refundReceiver: string
    nonce: string
  }
  /** Approval transactions seen from this device, oldest first. Each one is a link to the proposal. */
  approvals: string[]
  /** The transaction that executed it, when this device saw it run. */
  executedTx?: string
  createdAt: number
}
