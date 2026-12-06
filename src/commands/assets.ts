import { Cli, z } from 'incur'
import {
  addCustomNft,
  addCustomToken,
  customNfts,
  customTokens,
  getNftHoldings,
  getTokenBalances,
  removeCustomNft,
  removeCustomToken,
} from '../lib/assets'
import { getBalance } from '../lib/balance'
import { chainNames, chains } from '../lib/chains'
import { canPrompt } from '../lib/prompt'
import { qrForTerminal } from '../lib/qr-text'
import { chainFrom, chainOption, ownerAddress, rpcOption } from './shared'

const readOnly = { annotations: { readOnlyHint: true } } as const
const targetArg = z
  .string()
  .optional()
  .describe('0x address, ENS name or wallet label (default: the selected wallet)')

const ownerSchema = {
  address: z.string().describe('Checksummed address'),
  ensName: z.string().nullable().describe('ENS name the address was resolved from'),
  chain: z.enum(chainNames),
}

const tokenSchema = z.object({
  address: z.string(),
  name: z.string(),
  symbol: z.string(),
  decimals: z.number(),
  balance: z.string().nullable().describe('Decimal string; null when the read failed'),
  raw: z.string().nullable().describe('Integer string in the smallest unit'),
  verified: z.boolean().describe('On the bundled token list'),
  custom: z.boolean().describe('Added with `ethnym token add`'),
})

const listedToken = z.object({ chainId: z.number(), address: z.string(), name: z.string(), symbol: z.string(), decimals: z.number() })
const listedNft = z.object({ chainId: z.number(), address: z.string(), name: z.string(), symbol: z.string(), standard: z.string() })

export function registerAssetCommands(cli: Cli.Cli<any, any, any>) {
  cli.command('balance', {
    description: 'Show the native balance of an address, ENS name or wallet',
    args: z.object({ target: targetArg }),
    options: z.object({ chain: chainOption, rpc: rpcOption }),
    alias: { chain: 'c' },
    // MCP serves commands through call_read_tool or call_write_tool. Commands are
    // writes unless marked read-only, so signing commands need approval by default.
    mcp: { annotations: { title: 'Get balance', readOnlyHint: true } },
    output: z.object({
      ...ownerSchema,
      chainId: z.number(),
      symbol: z.string().describe('Native currency symbol'),
      balance: z.string().describe('Balance in the native unit, as a decimal string'),
      wei: z.string().describe('Balance in wei, as an integer string'),
    }),
    examples: [
      { args: { target: 'vitalik.eth' }, description: 'Balance on your default chain' },
      { args: { target: '0xd8dA6BF26964aF9D7eEd9e03E53415D37aA96045' }, options: { chain: 'base' }, description: 'Balance on Base' },
    ],
    run: async ({ args, options }) => {
      const chain = await chainFrom(options.chain)
      const target = args.target ?? (await ownerAddress(undefined, chain)).address
      return getBalance({ target, chain, rpcUrl: options.rpc })
    },
  })

  cli.command('address', {
    description: "Show a wallet's full address to receive funds, with a QR code at a terminal",
    args: z.object({ wallet: z.string().optional().describe('Wallet label or address (default: the selected wallet)') }),
    options: z.object({ qr: z.boolean().default(true).describe('Show a QR code, at a terminal') }),
    mcp: readOnly,
    output: z.object({ address: z.string(), label: z.string().nullable() }),
    run: async ({ args, options }) => {
      const owner = await ownerAddress(args.wallet, 'ethereum')
      if (options.qr && canPrompt()) process.stdout.write(`${qrForTerminal(owner.address)}\n\n`)
      return { address: owner.address, label: owner.walletLabel }
    },
  })

  cli.command('tokens', {
    description: 'Show ERC-20 balances: listed tokens held, and every token added with `ethnym token add`',
    args: z.object({ target: targetArg }),
    options: z.object({ chain: chainOption, rpc: rpcOption, all: z.boolean().optional().describe('Include listed tokens at zero') }),
    alias: { chain: 'c' },
    mcp: readOnly,
    output: z.object({ ...ownerSchema, tokens: z.array(tokenSchema) }),
    run: async ({ args, options }) => {
      const chain = await chainFrom(options.chain)
      const owner = await ownerAddress(args.target, chain, options.rpc)
      const tokens = await getTokenBalances({ owner: owner.address, chain, rpcUrl: options.rpc, all: options.all })
      return { address: owner.address, ensName: owner.ensName, chain, tokens }
    },
  })

  cli.command('nfts', {
    description: 'Show NFTs owned in the listed and added collections. Token ids need ERC-721 Enumerable',
    args: z.object({ target: targetArg }),
    options: z.object({ chain: chainOption, rpc: rpcOption }),
    alias: { chain: 'c' },
    mcp: readOnly,
    output: z.object({
      ...ownerSchema,
      collections: z.array(
        z.object({
          address: z.string(),
          name: z.string(),
          symbol: z.string(),
          count: z.string().nullable(),
          tokenIds: z.array(z.string()),
          enumerable: z.boolean(),
          verified: z.boolean(),
          custom: z.boolean(),
        }),
      ),
    }),
    run: async ({ args, options }) => {
      const chain = await chainFrom(options.chain)
      const owner = await ownerAddress(args.target, chain, options.rpc)
      return { address: owner.address, ensName: owner.ensName, chain, collections: await getNftHoldings({ owner: owner.address, chain, rpcUrl: options.rpc }) }
    },
  })

  const token = Cli.create('token', { description: 'Tokens you add to the bundled list (custom tokens)' })
  token.command('add', {
    description: "Add a token by contract address. Its name, symbol and decimals are read from the chain",
    args: z.object({ address: z.string().describe('Token contract address') }),
    options: z.object({ chain: chainOption, rpc: rpcOption }),
    output: listedToken,
    run: async ({ args, options }) => addCustomToken(await chainFrom(options.chain), args.address, options.rpc),
  })
  token.command('remove', {
    description: 'Remove an added token',
    args: z.object({ address: z.string().describe('Token contract address') }),
    options: z.object({ chain: chainOption }),
    output: listedToken,
    run: async ({ args, options }) => removeCustomToken(await chainFrom(options.chain), args.address),
  })
  token.command('list', {
    description: 'List added tokens',
    options: z.object({ chain: chainOption.describe('Only this chain (default: every chain)') }),
    mcp: readOnly,
    output: z.object({ tokens: z.array(listedToken) }),
    run: async ({ options }) => ({
      tokens: (await customTokens()).filter((t) => !options.chain || t.chainId === chains[options.chain].id),
    }),
  })

  const nft = Cli.create('nft', { description: 'NFT collections you add to the bundled list' })
  nft.command('add', {
    description: 'Add an ERC-721 collection by contract address',
    args: z.object({ address: z.string().describe('Collection contract address') }),
    options: z.object({ chain: chainOption, rpc: rpcOption }),
    output: listedNft,
    run: async ({ args, options }) => addCustomNft(await chainFrom(options.chain), args.address, options.rpc),
  })
  nft.command('remove', {
    description: 'Remove an added collection',
    args: z.object({ address: z.string().describe('Collection contract address') }),
    options: z.object({ chain: chainOption }),
    output: listedNft,
    run: async ({ args, options }) => removeCustomNft(await chainFrom(options.chain), args.address),
  })
  nft.command('list', {
    description: 'List added collections',
    options: z.object({ chain: chainOption.describe('Only this chain (default: every chain)') }),
    mcp: readOnly,
    output: z.object({ collections: z.array(listedNft) }),
    run: async ({ options }) => ({
      collections: (await customNfts()).filter((c) => !options.chain || c.chainId === chains[options.chain].id),
    }),
  })

  cli.command(token).command(nft)
}
