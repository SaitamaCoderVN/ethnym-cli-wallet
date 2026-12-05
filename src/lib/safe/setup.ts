import {
  type Address,
  concat,
  decodeFunctionData,
  encodeFunctionData,
  encodePacked,
  getAddress,
  getContractAddress,
  type Hex,
  isAddressEqual,
  keccak256,
  pad,
  zeroAddress,
} from 'viem'
import type { SafeSetup } from '@/types/safe'
import { WalletError } from '../errors'
import { factoryAbi, SENTINEL, safeAbi, safeToL2SetupAbi } from './abi'
import { PROXY_CREATION_CODE, SAFE_1_5_0, SAFE_VERSION } from './deployments'

// A new Safe, the way Safe{Wallet} makes one: the v1.5.0 factory and plain
// singleton, plus a setup call to SafeToL2Setup, which switches the Safe to the
// L2 singleton on every chain but Ethereum mainnet. The factory's inputs are
// the same everywhere, so the Safe has the same address on every chain.

/** Checks owners and threshold, and builds the setup (salt nonce 0 unless given). */
export function newSafeSetup({ owners, threshold, saltNonce = 0n }: { owners: Address[]; threshold: number; saltNonce?: bigint }): SafeSetup {
  if (owners.length === 0) throw new WalletError('INVALID_INPUT', 'A Safe needs at least one signer')
  const seen = new Set<string>()
  for (const owner of owners) {
    if (isAddressEqual(owner, zeroAddress) || isAddressEqual(owner, SENTINEL)) {
      throw new WalletError('INVALID_INPUT', `${owner} can't be a signer`)
    }
    if (seen.has(owner.toLowerCase())) throw new WalletError('INVALID_INPUT', `${getAddress(owner)} is listed twice`)
    seen.add(owner.toLowerCase())
  }
  if (!Number.isInteger(threshold) || threshold < 1 || threshold > owners.length) {
    throw new WalletError('INVALID_INPUT', `The threshold must be from 1 to ${owners.length} (the number of signers)`)
  }
  if (saltNonce < 0n) throw new WalletError('INVALID_INPUT', 'The salt nonce must be 0 or more')
  return { ...STANDARD_CONTRACTS, owners: owners.map((o) => getAddress(o)), threshold, saltNonce: saltNonce.toString() }
}

/** Everything in a new Safe's setup but its owners, threshold and salt nonce. */
const STANDARD_CONTRACTS = {
  version: SAFE_VERSION,
  factory: SAFE_1_5_0.factory.address,
  singleton: SAFE_1_5_0.singleton.address,
  to: SAFE_1_5_0.safeToL2Setup.address,
  data: encodeFunctionData({ abi: safeToL2SetupAbi, functionName: 'setupToL2', args: [SAFE_1_5_0.singletonL2.address] }),
  fallbackHandler: SAFE_1_5_0.fallbackHandler.address,
  paymentToken: zeroAddress,
  payment: '0',
  paymentReceiver: zeroAddress,
} as const satisfies Omit<SafeSetup, 'owners' | 'threshold' | 'saltNonce'>

/** The setup() call the factory makes on the new proxy. */
export function safeInitializer(setup: SafeSetup): Hex {
  return encodeFunctionData({
    abi: safeAbi,
    functionName: 'setup',
    args: [
      setup.owners as Address[],
      BigInt(setup.threshold),
      setup.to as Address,
      setup.data as Hex,
      setup.fallbackHandler as Address,
      setup.paymentToken as Address,
      BigInt(setup.payment),
      setup.paymentReceiver as Address,
    ],
  })
}

/**
 * The Safe's address: CREATE2 from the factory, with the salt
 * keccak256(keccak256(initializer) ++ saltNonce) and the proxy's creation code
 * plus the singleton. Works offline. Only for the v1.5.0 factory, whose
 * creation code ethnym carries.
 */
export function predictSafeAddress(setup: SafeSetup): Address {
  if (!isAddressEqual(setup.factory as Address, SAFE_1_5_0.factory.address)) {
    throw new WalletError('SAFE_UNSUPPORTED', `ethnym can only work out addresses for Safes from the v${SAFE_VERSION} factory`)
  }
  const salt = keccak256(encodePacked(['bytes32', 'uint256'], [keccak256(safeInitializer(setup)), BigInt(setup.saltNonce)]))
  return getContractAddress({
    opcode: 'CREATE2',
    from: setup.factory as Address,
    salt,
    bytecode: concat([PROXY_CREATION_CODE, pad(setup.singleton as Address)]),
  })
}

/** The factory call that deploys the Safe. Anyone can send it; the address only depends on the setup. */
export function safeDeploymentCall(setup: SafeSetup): { to: Address; value: bigint; data: Hex } {
  return {
    to: getAddress(setup.factory),
    value: 0n,
    data: encodeFunctionData({
      abi: factoryAbi,
      functionName: 'createProxyWithNonce',
      args: [setup.singleton as Address, safeInitializer(setup), BigInt(setup.saltNonce)],
    }),
  }
}

/**
 * Reads a factory call back into a setup, or undefined if `data` isn't
 * createProxyWithNonce with a setup() initializer. For describing a deployment
 * from its bytes.
 */
export function decodeSafeDeployment(factory: Address, data: Hex): SafeSetup | undefined {
  try {
    const call = decodeFunctionData({ abi: factoryAbi, data })
    if (call.functionName !== 'createProxyWithNonce') return undefined
    const [singleton, initializer, saltNonce] = call.args
    const setup = decodeFunctionData({ abi: safeAbi, data: initializer })
    if (setup.functionName !== 'setup') return undefined
    const [owners, threshold, to, setupData, fallbackHandler, paymentToken, payment, paymentReceiver] = setup.args
    return {
      version: isAddressEqual(factory, SAFE_1_5_0.factory.address) ? SAFE_VERSION : 'unknown',
      factory: getAddress(factory),
      singleton: getAddress(singleton),
      owners: owners.map((o) => getAddress(o)),
      threshold: Number(threshold),
      to: getAddress(to),
      data: setupData,
      fallbackHandler: getAddress(fallbackHandler),
      paymentToken: getAddress(paymentToken),
      payment: payment.toString(),
      paymentReceiver: getAddress(paymentReceiver),
      saltNonce: saltNonce.toString(),
    }
  } catch {
    return undefined
  }
}

/**
 * Whether a setup uses exactly the contracts ethnym deploys with: the v1.5.0
 * factory and singleton, SafeToL2Setup to the L2 singleton, the standard
 * fallback handler, and no payment. Owners and threshold can be anything.
 */
export function isStandardSetup(setup: SafeSetup): boolean {
  const fields = ['factory', 'singleton', 'to', 'data', 'fallbackHandler', 'paymentToken', 'payment', 'paymentReceiver'] as const
  return fields.every((field) => String(setup[field]).toLowerCase() === String(STANDARD_CONTRACTS[field]).toLowerCase())
}
