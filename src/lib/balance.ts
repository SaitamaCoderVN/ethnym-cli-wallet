import { type Address, formatUnits } from 'viem'
import { type ChainName, chains } from './chains'
import { connect, resolveTarget, rpc } from './network'
import { report } from './progress'
import { findWalletByLabel } from './wallets'

export type BalanceRequest = {
  /** A 0x address, an ENS name or a saved wallet's label. */
  target: string
  chain: ChainName
  /** RPC URL for `chain`. Defaults to the chain's custom RPC, then zxstim-rpc. */
  rpcUrl?: string | undefined
}

export type Balance = {
  /** Checksummed address the balance belongs to. */
  address: Address
  /** The ENS name `address` was resolved from, if one was given. */
  ensName: string | null
  chain: ChainName
  chainId: number
  symbol: string
  /** Decimal string in the native unit, e.g. "1.5". */
  balance: string
  /** Integer string in wei. Amounts are strings so no precision is lost. */
  wei: string
}

export async function getBalance({ target, chain, rpcUrl }: BalanceRequest): Promise<Balance> {
  // ENS lives on mainnet. Reuse a custom RPC only when it is a mainnet one.
  const { address, ensName } = await resolveTarget(target, {
    mainnetRpcUrl: chain === 'ethereum' ? rpcUrl : undefined,
    findWallet: findWalletByLabel,
  })
  const network = await connect(chain, rpcUrl)
  const { nativeCurrency } = chains[chain]
  report(`Reading the ${nativeCurrency.symbol} balance…`)
  const wei = await rpc(() => network.client.getBalance({ address }))
  return {
    address,
    ensName,
    chain,
    chainId: network.chainId,
    symbol: nativeCurrency.symbol,
    balance: formatUnits(wei, nativeCurrency.decimals),
    wei: wei.toString(),
  }
}
