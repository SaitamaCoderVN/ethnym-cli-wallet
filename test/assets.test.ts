import { describe, expect, test } from 'bun:test'
import {
  addCustomNft,
  addCustomToken,
  customTokens,
  findToken,
  getNftHoldings,
  getTokenBalances,
  removeCustomToken,
} from '../src/lib/assets'
import { addContact, contactAddress, findContact, removeContact, searchContacts } from '../src/lib/contacts'
import { activeRpcFor, addRpc, loadSettings, removeRpc, resetRpc, rpcUrlFor, setOfflineMode, selectRpc, validateUrl } from '../src/lib/settings-store'
import { ANVIL, useTempHome, VITALIK } from './helpers'
import { mockChain } from './mock-chain'

useTempHome()

const USDC = '0xA0b86991c6218b36c1d19D4a2e9Eb0cE3606eB48' // on the bundled list
const MINE = '0x1111111111111111111111111111111111111111' // not on it
const BAYC = '0xBC4CA0EdA7647A8aB7C2061c2E118A18a936f13D' // on the bundled NFT list
const ART = '0x2222222222222222222222222222222222222222'

const chain = () =>
  mockChain({
    tokens: {
      [USDC]: { name: 'USD Coin', symbol: 'USDC', decimals: 6, balances: { [VITALIK]: 1_500_000n } },
      [MINE]: { name: 'Mine', symbol: 'MINE', decimals: 18, balances: {} },
    },
    nfts: {
      [BAYC]: { name: 'BoredApeYachtClub', symbol: 'BAYC', owners: { '1': VITALIK, '9': VITALIK, '2': ANVIL[0] } },
      [ART]: { name: 'Art', symbol: 'ART', owners: { '5': VITALIK }, enumerable: false },
    },
  })

describe('tokens', () => {
  test('shows listed tokens with a balance, and added tokens even at zero', async () => {
    const mock = chain()
    try {
      expect((await addCustomToken('ethereum', MINE, mock.url)).symbol).toBe('MINE')
      expect(await addCustomToken('ethereum', MINE, mock.url).catch((e) => e.code)).toBe('DUPLICATE')
      const tokens = await getTokenBalances({ owner: VITALIK, chain: 'ethereum', rpcUrl: mock.url })
      expect(tokens.map((t) => [t.symbol, t.balance, t.verified, t.custom])).toEqual([
        ['USDC', '1.5', true, false],
        ['MINE', '0', false, true],
      ])
      expect((await findToken('ethereum', 'usdc')).address).toBe(USDC)
      await removeCustomToken('ethereum', MINE.toLowerCase())
      expect(await customTokens()).toEqual([])
    } finally {
      mock.stop()
    }
  })

  test('refuses an address that is not a token', async () => {
    const mock = chain()
    try {
      expect(await addCustomToken('ethereum', ANVIL[1], mock.url).catch((e) => e.code)).toBe('NOT_FOUND')
      expect(await addCustomToken('ethereum', '0x123', mock.url).catch((e) => e.code)).toBe('INVALID_INPUT')
    } finally {
      mock.stop()
    }
  })
})

test('NFTs: ids from enumerable collections, counts from the rest', async () => {
  const mock = chain()
  try {
    await addCustomNft('ethereum', ART, mock.url)
    const holdings = await getNftHoldings({ owner: VITALIK, chain: 'ethereum', rpcUrl: mock.url })
    expect(holdings.map((h) => [h.symbol, h.count, h.tokenIds, h.enumerable])).toEqual([
      ['BAYC', '2', ['1', '9'], true],
      ['ART', '1', [], false],
    ])
  } finally {
    mock.stop()
  }
})

describe('settings', () => {
  test('custom RPCs are per chain, checked against the chain, and keep the web shape', async () => {
    const mainnet = mockChain({ chainId: 1 })
    const base = mockChain({ chainId: 8453 })
    try {
      expect(await addRpc({ url: base.url, chain: 'ethereum' }).catch((e) => e.code)).toBe('CHAIN_MISMATCH')
      const m = await addRpc({ url: mainnet.url, name: 'Local', chain: 'ethereum' })
      const b = await addRpc({ url: base.url, chain: 'base' })
      await selectRpc('local')
      await selectRpc(b.id)
      expect(await rpcUrlFor('ethereum')).toBe(mainnet.url)
      expect(await rpcUrlFor('base')).toBe(base.url)
      // The web wallet reads activeRpc for mainnet; other chains go in activeRpcs.
      const settings = await loadSettings()
      expect(settings.activeRpc).toEqual(m)
      expect(activeRpcFor(settings, 8453)).toEqual(b)
      await resetRpc('base')
      expect(await rpcUrlFor('base')).toBe('https://rpc.zxstim.com/rpc/base')
      await removeRpc(m.id)
      expect((await loadSettings()).activeRpc).toBeNull()
      expect(validateUrl('ftp://x')).toBe('RPC URL must use http or https')
    } finally {
      mainnet.stop()
      base.stop()
    }
  })

  test('offline mode blocks network reads', async () => {
    await setOfflineMode(true)
    expect(await getTokenBalances({ owner: VITALIK, chain: 'ethereum' }).catch((e) => e.code)).toBe('OFFLINE')
  })
})

test('contacts: added by address, found by name, never duplicated', async () => {
  const added = await addContact({ name: 'Vitalik', address: VITALIK.toLowerCase(), tags: [' eth ', ''], note: 'founder' })
  expect(added).toMatchObject({ address: VITALIK, chain: null, metadata: { tags: ['eth'], version: '0.0.1', note: 'founder' } })
  expect(await addContact({ name: 'Again', address: VITALIK }).catch((e) => e.code)).toBe('DUPLICATE')
  expect(await addContact({ name: 'Bad', address: 'nope' }).catch((e) => e.code)).toBe('INVALID_TARGET')
  expect((await searchContacts('ETH')).map((c) => c.name)).toEqual(['Vitalik'])
  expect(await contactAddress('vitalik')).toEqual({ address: VITALIK, label: 'Vitalik' })
  expect((await findContact(VITALIK.toLowerCase())).id).toBe(added.id)
  await removeContact('VITALIK')
  expect(await searchContacts()).toEqual([])
})
