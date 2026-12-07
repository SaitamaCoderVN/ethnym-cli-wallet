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
import { chainList, chainNames, chains } from '../lib/chains'
import { canPrompt } from '../lib/prompt'
import { qrForTerminal } from '../lib/qr-text'
import { columns, count, named } from '../lib/explain'
import { explained, said } from './explain'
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

const chainNameOf = (id: number) => chainList.find((c) => c.id === id)?.name ?? `chain ${id}`

const listedToken = z.object({ chainId: z.number(), address: z.string(), name: z.string(), symbol: z.string(), decimals: z.number() })
const listedNft = z.object({ chainId: z.number(), address: z.string(), name: z.string(), symbol: z.string(), standard: z.string() })

export function registerAssetCommands(cli: Cli.Cli) {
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
    run: explained(async ({ args, options }) => {
      const chain = await chainFrom(options.chain)
      const own = args.target ? undefined : await ownerAddress(undefined, chain)
      const balance = await getBalance({ target: own?.address ?? args.target ?? '', chain, rpcUrl: options.rpc })
      // A target that is neither the address nor an ENS name was a wallet label.
      const label = own?.walletLabel ?? (balance.ensName || args.target?.toLowerCase() === balance.address.toLowerCase() ? null : args.target)
      return said(balance, `${named(balance.address, balance.ensName ?? label)} has ${balance.balance} ${balance.symbol} on ${chains[chain].name}.`)
    }),
  })

  cli.command('address', {
    description: "Show a wallet's full address to receive funds, with a QR code at a terminal",
    args: z.object({ wallet: z.string().optional().describe('Wallet label or address (default: the selected wallet)') }),
    options: z.object({ qr: z.boolean().default(true).describe('Show a QR code, at a terminal') }),
    mcp: readOnly,
    output: z.object({ address: z.string(), label: z.string().nullable() }),
    run: explained(async ({ args, options }) => {
      const owner = await ownerAddress(args.wallet, 'ethereum')
      if (options.qr && canPrompt()) process.stdout.write(`${qrForTerminal(owner.address)}\n\n`)
      const whose = owner.walletLabel ? `${owner.walletLabel}'s address` : 'The address'
      return said(
        { address: owner.address, label: owner.walletLabel },
        `${whose}, to receive funds:\n\n  ${owner.address}\n\nIt is the same on ${chainList.map((c) => c.name).join(', ')}. Have the sender check it in full: scams use addresses that only start and end alike.`,
      )
    }),
  })

  cli.command('tokens', {
    description: 'Show ERC-20 balances: listed tokens held, and every token added with `ethnym token add`',
    args: z.object({ target: targetArg }),
    options: z.object({ chain: chainOption, rpc: rpcOption, all: z.boolean().optional().describe('Include listed tokens at zero') }),
    alias: { chain: 'c' },
    mcp: readOnly,
    output: z.object({ ...ownerSchema, tokens: z.array(tokenSchema) }),
    run: explained(async ({ args, options }) => {
      const chain = await chainFrom(options.chain)
      const owner = await ownerAddress(args.target, chain, options.rpc)
      const tokens = await getTokenBalances({ owner: owner.address, chain, rpcUrl: options.rpc, all: options.all })
      const data = { address: owner.address, ensName: owner.ensName, chain, tokens }
      const who = named(owner.address, owner.ensName ?? owner.walletLabel)
      const where = chains[chain].name
      if (!tokens.length) {
        return said(data, {
          text: `${who} holds none of the listed tokens on ${where}, and none you added.`,
          next: [{ command: 'token add <contract address>', description: "show a token that isn't listed" }],
        })
      }
      const rows = tokens.map((t) => [
        t.balance === null ? "couldn't read" : t.balance,
        t.symbol,
        t.name,
        t.address,
        [t.verified ? '' : 'not on the token list', t.custom ? 'added by you' : ''].filter(Boolean).join(', '),
      ])
      return said(data, `${who}'s tokens on ${where}:\n${columns(rows)}`)
    }),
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
    run: explained(async ({ args, options }) => {
      const chain = await chainFrom(options.chain)
      const owner = await ownerAddress(args.target, chain, options.rpc)
      const collections = await getNftHoldings({ owner: owner.address, chain, rpcUrl: options.rpc })
      const data = { address: owner.address, ensName: owner.ensName, chain, collections }
      const who = named(owner.address, owner.ensName ?? owner.walletLabel)
      const where = chains[chain].name
      if (!collections.length) {
        return said(data, {
          text: `${who} owns no NFTs in the listed collections on ${where}, or in any you added.`,
          next: [{ command: 'nft add <contract address>', description: "look in a collection that isn't listed" }],
        })
      }
      const rows = collections.map((c) => [
        `${c.name} (${c.symbol})`,
        c.count === null ? "couldn't read" : count(Number(c.count), 'NFT'),
        c.tokenIds.length ? `ids ${c.tokenIds.join(', ')}` : c.enumerable ? '' : "the collection doesn't list its ids",
        c.address,
      ])
      return said(data, `${who}'s NFTs on ${where}:\n${columns(rows)}`)
    }),
  })

  const token = Cli.create('token', { description: 'Tokens you add to the bundled list (custom tokens)' })
  token.command('add', {
    description: "Add a token by contract address. Its name, symbol and decimals are read from the chain",
    args: z.object({ address: z.string().describe('Token contract address') }),
    options: z.object({ chain: chainOption, rpc: rpcOption }),
    output: listedToken,
    run: explained(async ({ args, options }) => {
      const t = await addCustomToken(await chainFrom(options.chain), args.address, options.rpc)
      return said(t, {
        text: `Added ${t.symbol} (${t.name}, ${t.decimals} decimals) on ${chainNameOf(t.chainId)}: \`ethnym tokens\` shows its balance now. Its contract: ${t.address}`,
        next: [{ command: 'tokens', description: 'see your token balances' }],
      })
    }),
  })
  token.command('remove', {
    description: 'Remove an added token',
    args: z.object({ address: z.string().describe('Token contract address') }),
    options: z.object({ chain: chainOption }),
    output: listedToken,
    run: explained(async ({ args, options }) => {
      const t = await removeCustomToken(await chainFrom(options.chain), args.address)
      return said(t, `Removed ${t.symbol} (${t.name}, ${t.address}) from the tokens you added on ${chainNameOf(t.chainId)}. \`ethnym tokens\` shows it only if it is on the bundled list.`)
    }),
  })
  token.command('list', {
    description: 'List added tokens',
    options: z.object({ chain: chainOption.describe('Only this chain (default: every chain)') }),
    mcp: readOnly,
    output: z.object({ tokens: z.array(listedToken) }),
    run: explained(async ({ options }) => {
      const tokens = (await customTokens()).filter((t) => !options.chain || t.chainId === chains[options.chain].id)
      const where = options.chain ? ` on ${chains[options.chain].name}` : ''
      if (!tokens.length) {
        return said({ tokens }, `You haven't added any tokens${where}. Listed tokens show without it; \`ethnym token add <contract address>\` adds one that isn't.`)
      }
      return said({ tokens }, `Tokens you added${where}, shown beside the bundled list:\n${columns(tokens.map((t) => [chainNameOf(t.chainId), t.symbol, t.name, t.address]))}`)
    }),
  })

  const nft = Cli.create('nft', { description: 'NFT collections you add to the bundled list' })
  nft.command('add', {
    description: 'Add an ERC-721 collection by contract address',
    args: z.object({ address: z.string().describe('Collection contract address') }),
    options: z.object({ chain: chainOption, rpc: rpcOption }),
    output: listedNft,
    run: explained(async ({ args, options }) => {
      const c = await addCustomNft(await chainFrom(options.chain), args.address, options.rpc)
      return said(c, {
        text: `Added the ${c.name} (${c.symbol}) collection on ${chainNameOf(c.chainId)}: \`ethnym nfts\` looks in it now. Its contract: ${c.address}`,
        next: [{ command: 'nfts', description: 'see your NFTs' }],
      })
    }),
  })
  nft.command('remove', {
    description: 'Remove an added collection',
    args: z.object({ address: z.string().describe('Collection contract address') }),
    options: z.object({ chain: chainOption }),
    output: listedNft,
    run: explained(async ({ args, options }) => {
      const c = await removeCustomNft(await chainFrom(options.chain), args.address)
      return said(c, `Removed the ${c.name} (${c.symbol}, ${c.address}) collection on ${chainNameOf(c.chainId)}. \`ethnym nfts\` looks in it only if it is on the bundled list.`)
    }),
  })
  nft.command('list', {
    description: 'List added collections',
    options: z.object({ chain: chainOption.describe('Only this chain (default: every chain)') }),
    mcp: readOnly,
    output: z.object({ collections: z.array(listedNft) }),
    run: explained(async ({ options }) => {
      const collections = (await customNfts()).filter((c) => !options.chain || c.chainId === chains[options.chain].id)
      const where = options.chain ? ` on ${chains[options.chain].name}` : ''
      if (!collections.length) {
        return said({ collections }, `You haven't added any NFT collections${where}. \`ethnym nft add <contract address>\` adds one that isn't listed.`)
      }
      return said(
        { collections },
        `Collections you added${where}, looked in beside the bundled list:\n${columns(collections.map((c) => [chainNameOf(c.chainId), `${c.name} (${c.symbol})`, c.address]))}`,
      )
    }),
  })

  cli.command(token).command(nft)
}
