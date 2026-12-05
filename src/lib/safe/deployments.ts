import type { Address, Hex } from 'viem'

// Safe's contracts, from safe-deployments (v1.37.68), with each code hash
// checked on all six supported chains with eth_getCode. Only canonical (and,
// for 1.3.0, eip155) EVM deployments: no zkSync ones, which our chains don't use.

export type SafeContract = { address: Address; codeHash: Hex }

/** The version new Safes are created with, as Safe{Wallet} does on these chains. */
export const SAFE_VERSION = '1.5.0'

/** What a new Safe is made of: v1.5.0, the plain singleton plus SafeToL2Setup, so it has one address on every chain. */
export const SAFE_1_5_0 = {
  factory: { address: '0x14F2982D601c9458F93bd70B218933A6f8165e7b', codeHash: '0x967dae4cda22b0c9ef7f31b010bdc1ceb0af9904b0c3dc060b5302e4c18a4529' },
  singleton: { address: '0xFf51A5898e281Db6DfC7855790607438dF2ca44b', codeHash: '0xdda019cbd7c867a533a2a86e5c53434fdc50b13122b5a5ddb4a8df61b31c20f2' },
  singletonL2: { address: '0xEdd160fEBBD92E350D4D398fb636302fccd67C7e', codeHash: '0x180193227186ccb85316c94db1f0d156ed932b14712cfaac78901899178572dc' },
  safeToL2Setup: { address: '0x900C7589200010D6C6eCaaE5B06EBe653bc2D82a', codeHash: '0xf6034d841bcbff8912aa55526b0f1609212536aaf60bb16f5e8a269a4ab38f18' },
  fallbackHandler: { address: '0x3EfCBb83A4A7AfcB4F68D501E2c2203a38be77f4', codeHash: '0x3c6a85bcf7b563daa624b884b4e9a1b9fa5371edde7be945d998071a48f28bbc' },
  multiSendCallOnly: { address: '0xA83c336B20401Af773B6219BA5027174338D1836', codeHash: '0xcdbdcec38d2f1c7d961b0029ff8416b7e86e9974d6f0e9c9580c7d17fcfb6663' },
} as const satisfies Record<string, SafeContract>

export type SafeVersion = '1.3.0' | '1.4.1' | '1.5.0'

/** The Safe singletons ethnym recognizes, behind a Safe's proxy (its storage slot 0). */
export const KNOWN_SINGLETONS: (SafeContract & { version: SafeVersion; l2: boolean })[] = [
  { version: '1.3.0', l2: false, address: '0xd9Db270c1B5E3Bd161E8c8503c55cEABeE709552', codeHash: '0xbba688fbdb21ad2bb58bc320638b43d94e7d100f6f3ebaab0a4e4de6304b1c2e' },
  { version: '1.3.0', l2: false, address: '0x69f4D1788e39c87893C980c06EdF4b7f686e2938', codeHash: '0xbba688fbdb21ad2bb58bc320638b43d94e7d100f6f3ebaab0a4e4de6304b1c2e' },
  { version: '1.3.0', l2: true, address: '0x3E5c63644E683549055b9Be8653de26E0B4CD36E', codeHash: '0x21842597390c4c6e3c1239e434a682b054bd9548eee5e9b1d6a4482731023c0f' },
  { version: '1.3.0', l2: true, address: '0xfb1bffC9d739B8D520DaF37dF666da4C687191EA', codeHash: '0x21842597390c4c6e3c1239e434a682b054bd9548eee5e9b1d6a4482731023c0f' },
  { version: '1.4.1', l2: false, address: '0x41675C099F32341bf84BFc5382aF534df5C7461a', codeHash: '0x1fe2df852ba3299d6534ef416eefa406e56ced995bca886ab7a553e6d0c5e1c4' },
  { version: '1.4.1', l2: true, address: '0x29fcB43b46531BcA003ddC8FCB67FFE91900C762', codeHash: '0xb1f926978a0f44a2c0ec8fe822418ae969bd8c3f18d61e5103100339894f81ff' },
  { version: '1.5.0', l2: false, address: '0xFf51A5898e281Db6DfC7855790607438dF2ca44b', codeHash: '0xdda019cbd7c867a533a2a86e5c53434fdc50b13122b5a5ddb4a8df61b31c20f2' },
  { version: '1.5.0', l2: true, address: '0xEdd160fEBBD92E350D4D398fb636302fccd67C7e', codeHash: '0x180193227186ccb85316c94db1f0d156ed932b14712cfaac78901899178572dc' },
]

/** MultiSendCallOnly: the only contract a Safe transaction may delegatecall, for a batch of plain calls. */
export const KNOWN_MULTI_SEND_CALL_ONLY: (SafeContract & { version: SafeVersion })[] = [
  { version: '1.3.0', address: '0x40A2aCCbd92BCA938b02010E17A5b8929b49130D', codeHash: '0xa9865ac2d9c7a1591619b188c4d88167b50df6cc0c5327fcbd1c8c75f7c066ad' },
  { version: '1.3.0', address: '0xA1dabEF33b3B82c7814B6D82A79e50F4AC44102B', codeHash: '0xa9865ac2d9c7a1591619b188c4d88167b50df6cc0c5327fcbd1c8c75f7c066ad' },
  { version: '1.4.1', address: '0x9641d764fc13c8B624c04430C7356C1C7C8102e2', codeHash: '0xecd5bd14a08c5d2122379900b2f272bdf107a7e92423c10dd5fe3254386c9939' },
  { version: '1.5.0', address: '0xA83c336B20401Af773B6219BA5027174338D1836', codeHash: '0xcdbdcec38d2f1c7d961b0029ff8416b7e86e9974d6f0e9c9580c7d17fcfb6663' },
]

/** Safe's standard fallback handlers. Any other one is flagged. */
export const KNOWN_FALLBACK_HANDLERS: (SafeContract & { version: SafeVersion })[] = [
  { version: '1.3.0', address: '0xf48f2B2d2a534e402487b3ee7C18c33Aec0Fe5e4', codeHash: '0x03e69f7ce809e81687c69b19a7d7cca45b6d551ffdec73d9bb87178476de1abf' },
  { version: '1.3.0', address: '0x017062a1dE2FE6b99BE3d9d37841FeD19F573804', codeHash: '0x03e69f7ce809e81687c69b19a7d7cca45b6d551ffdec73d9bb87178476de1abf' },
  { version: '1.4.1', address: '0xfd0732Dc9E303f09fCEf3a7388Ad10A83459Ec99', codeHash: '0x7c6007a5d711cea8dfd5d91f5940ec29c7f200fe511eb1fc1397b367af3c42f9' },
  { version: '1.5.0', address: '0x3EfCBb83A4A7AfcB4F68D501E2c2203a38be77f4', codeHash: '0x3c6a85bcf7b563daa624b884b4e9a1b9fa5371edde7be945d998071a48f28bbc' },
]

/** The SafeToL2Setup contracts, which a Safe's setup may call. */
export const KNOWN_SAFE_TO_L2_SETUP: (SafeContract & { version: SafeVersion })[] = [
  { version: '1.4.1', address: '0xBD89A1CE4DDe368FFAB0eC35506eEcE0b1fFdc54', codeHash: '0x2f25df28caf984366ee584e13241707e85dcd5a6ea0c14267928dafc1fd6274b' },
  { version: '1.5.0', address: '0x900C7589200010D6C6eCaaE5B06EBe653bc2D82a', codeHash: '0xf6034d841bcbff8912aa55526b0f1609212536aaf60bb16f5e8a269a4ab38f18' },
]

/**
 * The v1.5.0 factory's proxyCreationCode(), the same on every chain. A Safe's
 * address is CREATE2 over this plus the singleton, so it can be worked out
 * offline. Online, the factory's code hash is checked, which covers this too.
 */
export const PROXY_CREATION_CODE: Hex =
  '0x608060405234801561001057600080fd5b506040516101b63803806101b68339818101604052602081101561003357600080fd5b8101908080519060200190929190505050600073ffffffffffffffffffffffffffffffffffffffff168173ffffffffffffffffffffffffffffffffffffffff1614156100ca576040517f08c379a00000000000000000000000000000000000000000000000000000000081526004018080602001828103825260228152602001806101946022913960400191505060405180910390fd5b806000806101000a81548173ffffffffffffffffffffffffffffffffffffffff021916908373ffffffffffffffffffffffffffffffffffffffff16021790555050607b806101196000396000f3fe608060405260005463a619486e60003560e01c14156024578060601b606c5260206060f35b3660008037600080366000845af43d6000803e806040573d6000fd5b3d6000f3fea2646970667358221220e61834ebd2d8cd909d362bf67c47ef58fd665df38e6dd036ce65611101d072e964736f6c63430007060033496e76616c69642073696e676c65746f6e20616464726573732070726f7669646564'
