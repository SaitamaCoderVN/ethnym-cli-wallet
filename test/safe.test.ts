import { describe, expect, test } from 'bun:test'
import { z } from 'incur'
import { encodeFunctionData, erc20Abi, getAddress, type Hex, zeroAddress } from 'viem'
import { privateKeyToAccount } from 'viem/accounts'
import { describeSafeTx, describeTransaction } from '../src/lib/agent/describe'
import { thresholdWarnings } from '../src/lib/safe/create'
import { SAFE_1_5_0 } from '../src/lib/safe/deployments'
import {
  decodeMultiSend,
  deployAndExecuteCall,
  encodeMultiSend,
  packedSigners,
  packSignatures,
  plainSafeTx,
  type SafeTx,
  safeTxFromJson,
  safeTxHashes,
  safeTxToJson,
  safeTxTypedData,
} from '../src/lib/safe/safe-tx'
import { decodeSafeDeployment, isStandardSetup, newSafeSetup, predictSafeAddress, safeDeploymentCall } from '../src/lib/safe/setup'
import type { SafeSetup } from '../src/types/safe'
import { ANVIL, ANVIL_KEY_1, parseJson, VITALIK } from './helpers'

const ANVIL_KEYS = [
  '0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80',
  ANVIL_KEY_1,
  '0x5de4111afa1a4b94908f83103eb1f1706367c2e68ca870fc3fb9a804cdab365a',
] as const

async function code(fn: () => unknown) {
  try {
    await fn()
    return 'no error'
  } catch (e) {
    return (e as { code?: string }).code ?? String(e)
  }
}

describe('Safe addresses', () => {
  test('match a Safe that Safe{Wallet} created on mainnet', () => {
    // Created in tx 0x497b3e56c44796927dfc41c6eca5d94a2073e39ac3505fd4f5d1e8af3f42efd6, with Safe{Wallet}'s payment receiver.
    const setup: SafeSetup = {
      version: '1.5.0',
      factory: '0x14F2982D601c9458F93bd70B218933A6f8165e7b',
      singleton: '0xFf51A5898e281Db6DfC7855790607438dF2ca44b',
      owners: [
        '0x3fc6ABc9041bf99F9C393a726feD7690d1825e42',
        '0x4EA4987211EbE22E83aAAFc1b38aaa6127C101eF',
        '0x5524EBe33D9C00d7c56b609072c5D84BD7cefFD9',
        '0xBC63F1ce6f4E1B8f98f72D47b061EC88A984d61a',
        '0x7105648CCbe959471459BFf470e8a87f6C493b4c',
      ],
      threshold: 1,
      to: '0x900C7589200010D6C6eCaaE5B06EBe653bc2D82a',
      data: '0xfe51f643000000000000000000000000edd160febbd92e350d4d398fb636302fccd67c7e',
      fallbackHandler: '0x3EfCBb83A4A7AfcB4F68D501E2c2203a38be77f4',
      paymentToken: zeroAddress,
      payment: '0',
      paymentReceiver: '0x5afe7A11E7000000000000000000000000000000',
      saltNonce: '0',
    }
    expect(predictSafeAddress(setup)).toBe('0xBBAe273A30Ea995A576cB9677bE853Caeed13110')
    // The same setup, read back from the deployment call.
    const call = safeDeploymentCall(setup)
    expect(call.to).toBe(SAFE_1_5_0.factory.address)
    expect(decodeSafeDeployment(call.to, call.data)).toEqual(setup)
    // Safe{Wallet}'s payment receiver makes it non-standard for ethnym, which pays nobody.
    expect(isStandardSetup(setup)).toBe(false)
  })

  test("ethnym's setup: SafeToL2Setup, v1.5.0, and the salt nonce changes the address", () => {
    const owners: `0x${string}`[] = ['0x1111111111111111111111111111111111111111', '0x2222222222222222222222222222222222222222', '0x3333333333333333333333333333333333333333']
    const setup = newSafeSetup({ owners, threshold: 2 })
    expect(setup).toMatchObject({ version: '1.5.0', singleton: SAFE_1_5_0.singleton.address, to: SAFE_1_5_0.safeToL2Setup.address, paymentReceiver: zeroAddress, saltNonce: '0' })
    expect(isStandardSetup(setup)).toBe(true)
    // Checked against the factory's own eth_call on ethereum, base and arbitrum.
    expect(predictSafeAddress(setup)).toBe('0x04f8e78a53AEB24EC1486E67655c1E0185C519Ad')
    expect(predictSafeAddress(newSafeSetup({ owners, threshold: 2, saltNonce: 1n }))).not.toBe('0x04f8e78a53AEB24EC1486E67655c1E0185C519Ad')
    // Owner order is part of the address.
    expect(predictSafeAddress(newSafeSetup({ owners: owners.toReversed(), threshold: 2 }))).not.toBe('0x04f8e78a53AEB24EC1486E67655c1E0185C519Ad')
  })

  test('refuses setups the Safe would reject', async () => {
    const a = '0x1111111111111111111111111111111111111111'
    const b = '0x2222222222222222222222222222222222222222'
    expect(await code(() => newSafeSetup({ owners: [], threshold: 1 }))).toBe('INVALID_INPUT')
    expect(await code(() => newSafeSetup({ owners: [a, b], threshold: 3 }))).toBe('INVALID_INPUT')
    expect(await code(() => newSafeSetup({ owners: [a, b], threshold: 0 }))).toBe('INVALID_INPUT')
    expect(await code(() => newSafeSetup({ owners: [a, getAddress(a)], threshold: 1 }))).toBe('INVALID_INPUT')
    expect(await code(() => newSafeSetup({ owners: [zeroAddress], threshold: 1 }))).toBe('INVALID_INPUT')
    expect(await code(() => newSafeSetup({ owners: ['0x0000000000000000000000000000000000000001'], threshold: 1 }))).toBe('INVALID_INPUT')
    expect(await code(() => newSafeSetup({ owners: [a], threshold: 1, saltNonce: -1n }))).toBe('INVALID_INPUT')
  })

  test("warns about 1 out of n and n out of n, as Safe{Wallet} does", () => {
    expect(thresholdWarnings(1, 3)).toHaveLength(1)
    expect(thresholdWarnings(3, 3)).toHaveLength(1)
    expect(thresholdWarnings(2, 3)).toEqual([])
    // 1 out of 1 is both.
    expect(thresholdWarnings(1, 1)).toHaveLength(1)
  })
})

describe('Safe transactions', () => {
  const SAFE = '0x224A7a166FE4Ced3a0B38ed9DF272e25168EFDEe'

  test("hash to what the Safe's getTransactionHash returns on mainnet", () => {
    const transfer: SafeTx = {
      ...plainSafeTx({ to: VITALIK, value: 1_234_567_890_000_000_000n, data: encodeFunctionData({ abi: erc20Abi, functionName: 'transfer', args: [VITALIK, 1n] }) }, 42n),
    }
    expect(safeTxHashes(SAFE, 1, transfer).safeTxHash).toBe('0xcf18fda1e74fc7461f6368c46ad1ed594600c1b5a3cf1bba7b53e0e820eb81fd')
    const odd: SafeTx = {
      to: SAFE_1_5_0.multiSendCallOnly.address,
      value: 0n,
      data: '0x',
      operation: 1,
      safeTxGas: 5n,
      baseGas: 6n,
      gasPrice: 7n,
      gasToken: '0xA0b86991c6218b36c1d19D4a2e9Eb0cE3606eB48',
      refundReceiver: '0x1111111111111111111111111111111111111111',
      nonce: 0n,
    }
    expect(safeTxHashes(SAFE, 1, odd).safeTxHash).toBe('0xf4e2acb52702d965f2d0260e2bd6e7f09dd8db0fae45199c9ded1fac7cb55ea4')
    // Another chain, another hash.
    expect(safeTxHashes(SAFE, 8453, odd).safeTxHash).not.toBe('0xf4e2acb52702d965f2d0260e2bd6e7f09dd8db0fae45199c9ded1fac7cb55ea4')
  })

  test('round-trip through JSON, and refuse malformed fields', async () => {
    const tx = plainSafeTx({ to: VITALIK, value: 5n }, 3n)
    expect(safeTxFromJson(safeTxToJson(tx))).toEqual(tx)
    expect(parseJson(JSON.stringify(safeTxToJson(tx)), z.object({ value: z.unknown() })).value).toBe('5')
    expect(await code(() => safeTxFromJson({ ...safeTxToJson(tx), value: '-1' }))).toBe('INVALID_INPUT')
    expect(await code(() => safeTxFromJson({ ...safeTxToJson(tx), operation: 2 }))).toBe('INVALID_INPUT')
    expect(await code(() => safeTxFromJson({ ...safeTxToJson(tx), to: 'vitalik.eth' }))).toBe('INVALID_INPUT')
    expect(await code(() => safeTxFromJson({ ...safeTxToJson(tx), data: '0x123' }))).toBe('INVALID_INPUT')
  })

  test('pack signatures sorted by signer, after checking each one', async () => {
    const tx = plainSafeTx({ to: VITALIK, value: 1n }, 0n)
    const { safeTxHash } = safeTxHashes(SAFE, 1, tx)
    const accounts = ANVIL_KEYS.map((k) => privateKeyToAccount(k))
    const sigs = await Promise.all(accounts.map(async (a) => ({ signer: a.address, signature: await a.signTypedData(safeTxTypedData(SAFE, 1, tx)) })))
    // ANVIL[2] < ANVIL[1] < ANVIL[0] by address.
    const packed = await packSignatures(safeTxHash, sigs)
    expect(await packedSigners(safeTxHash, packed)).toEqual([ANVIL[2], ANVIL[1], ANVIL[0]].map((a) => getAddress(a)))
    // A signature claimed for the wrong signer.
    expect(await code(() => packSignatures(safeTxHash, [{ signer: ANVIL[1], signature: sigs[0]!.signature }]))).toBe('INVALID_SECRET')
    // eth_sign-style (v + 4) and pre-validated (v = 1) signatures are refused.
    const ethSign = `${sigs[0]!.signature.slice(0, 130)}1f` as Hex
    expect(await code(() => packSignatures(safeTxHash, [{ signer: ANVIL[0], signature: ethSign }]))).toBe('INVALID_INPUT')
    expect(await code(() => packSignatures(safeTxHash, [{ signer: ANVIL[0], signature: `${sigs[0]!.signature.slice(0, 130)}01` as Hex }]))).toBe('INVALID_INPUT')
  })

  test('multiSend data round-trips', () => {
    const calls = [
      { operation: 0 as const, to: getAddress(VITALIK), value: 1n, data: '0x' as Hex },
      { operation: 0 as const, to: getAddress(ANVIL[1]), value: 0n, data: '0xdeadbeef' as Hex },
    ]
    expect(decodeMultiSend(encodeMultiSend(calls))).toEqual(calls)
    expect(decodeMultiSend('0x1234')).toBeUndefined()
  })
})

describe('describing Safe transactions', () => {
  const owners = [ANVIL[0], ANVIL[1], ANVIL[2]]
  const setup = newSafeSetup({ owners: [...owners], threshold: 2 })
  const safe = predictSafeAddress(setup)

  test('a plain send has no problems; delegatecalls and refunds do', () => {
    const send = plainSafeTx({ to: VITALIK, value: 10n ** 17n }, 4n)
    const plain = describeSafeTx(1, safe, send)
    expect(plain.problems).toEqual([])
    expect(plain.lines).toEqual([
      `Safe: ${safe}`,
      'Network: Ethereum (chain 1)',
      'Safe nonce: 4',
      'Send 0.1 ETH',
      `To: ${VITALIK}`,
      `Safe tx hash: ${safeTxHashes(safe, 1, send).safeTxHash}`,
    ])
    expect(describeSafeTx(1, safe, { ...send, operation: 1 }).problems[0]).toContain('delegatecalls')
    expect(describeSafeTx(1, safe, { ...send, gasPrice: 1n }).problems[0]).toContain('gas refund')
    expect(describeSafeTx(1, safe, { ...send, refundReceiver: getAddress(VITALIK) }).problems[0]).toContain(VITALIK)
    // A batch through MultiSendCallOnly is fine, and shown call by call.
    const batch = describeSafeTx(1, safe, { ...send, to: SAFE_1_5_0.multiSendCallOnly.address, value: 0n, operation: 1, data: encodeMultiSend([{ operation: 0, to: VITALIK, value: 1n, data: '0x' }]) })
    expect(batch.problems).toEqual([])
    expect(batch.lines).toContain('A batch of 1 calls, in order:')
    // Calling the Safe itself changes it.
    expect(describeSafeTx(1, safe, { ...send, to: safe, value: 0n, data: '0x0d582f13' }).lines).toContain('It changes the Safe itself (its signers, threshold, modules or settings)')
  })

  test('the agent dialog shows a deployment, and a deploy-and-execute batch with the inner send', () => {
    const deploy = { chainId: 1, type: 'eip1559' as const, ...safeDeploymentCall(setup), gas: 300_000n, maxFeePerGas: 10n ** 10n }
    expect(describeTransaction(deploy)).toEqual([
      'Network: Ethereum (chain 1)',
      `Creates a Safe account: ${safe}`,
      'Signers (2 of 3 must sign):',
      ...owners.map((o) => `  ${o}`),
      'Max network fee: 0.003 ETH',
    ])
    const signatures: Hex = `0x${'11'.repeat(130)}`
    const both = deployAndExecuteCall(setup, safe, plainSafeTx({ to: VITALIK, value: 10n ** 17n }, 0n), signatures)
    const lines = describeTransaction({ chainId: 1, type: 'eip1559', ...both })
    expect(lines).toContain('A batch of 2 calls, in order:')
    expect(lines).toContain(`1. Creates a Safe account: ${safe}`)
    expect(lines).toContain(`2. Executes a transaction of the Safe ${safe} (2 signatures):`)
    expect(lines).toContain('     Send 0.1 ETH')
  })
})
