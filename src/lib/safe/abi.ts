import { parseAbi } from 'viem'

// The parts of Safe's contracts that ethnym calls. Signatures as in
// safe-smart-account v1.5.0; the read functions are the same since v1.3.0.

export const safeAbi = parseAbi([
  'function setup(address[] _owners, uint256 _threshold, address to, bytes data, address fallbackHandler, address paymentToken, uint256 payment, address paymentReceiver)',
  'function execTransaction(address to, uint256 value, bytes data, uint8 operation, uint256 safeTxGas, uint256 baseGas, uint256 gasPrice, address gasToken, address refundReceiver, bytes signatures) payable returns (bool success)',
  'function getTransactionHash(address to, uint256 value, bytes data, uint8 operation, uint256 safeTxGas, uint256 baseGas, uint256 gasPrice, address gasToken, address refundReceiver, uint256 _nonce) view returns (bytes32)',
  'function nonce() view returns (uint256)',
  'function getOwners() view returns (address[])',
  'function getThreshold() view returns (uint256)',
  'function VERSION() view returns (string)',
  'function getModulesPaginated(address start, uint256 pageSize) view returns (address[] array, address next)',
  'function approveHash(bytes32 hashToApprove)',
  'function approvedHashes(address owner, bytes32 hash) view returns (uint256)',
])

export const factoryAbi = parseAbi([
  'function createProxyWithNonce(address _singleton, bytes initializer, uint256 saltNonce) returns (address proxy)',
  'function proxyCreationCode() pure returns (bytes)',
])

export const safeToL2SetupAbi = parseAbi(['function setupToL2(address l2Singleton)'])

export const multiSendAbi = parseAbi(['function multiSend(bytes transactions) payable'])

/** Where a Safe keeps its guard, fallback handler and module guard (keccak256 of these names). */
export const SAFE_SLOTS = {
  singleton: '0x0000000000000000000000000000000000000000000000000000000000000000',
  /** keccak256("guard_manager.guard.address") */
  guard: '0x4a204f620c8c5ccdca3fd54d003badd85ba500436a431f0cbda4f558c93c34c8',
  /** keccak256("fallback_manager.handler.address") */
  fallbackHandler: '0x6c9a6c4a39284e37ed1cf53d337577d14212a4870fb976a4366c693b939918d5',
  /** keccak256("module_manager.module_guard.address"), from v1.5.0 */
  moduleGuard: '0xb104e0b93118902c651344349b610029d694cfdec91c589c91ebafbcd0289947',
} as const

/** The start (and end) of a Safe's linked lists of owners and modules. */
export const SENTINEL = '0x0000000000000000000000000000000000000001'
