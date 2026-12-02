import { Box, Text, useInput } from 'ink'
import { useEffect, useRef, useState } from 'react'
import { walletLabel } from '@/lib/wallet-meta'
import { getNftHoldings, getTokenBalances, type NftHolding, type TokenBalance } from '../../lib/assets'
import { type Balance, getBalance } from '../../lib/balance'
import { Form } from '../components/Form'
import { moveCursor, ScrollList } from '../components/ScrollList'
import { usePanel, useAppState } from '../state'
import { errorText } from '../util'

type Data = { native: Balance; tokens: TokenBalance[]; nfts: NftHolding[] }
type State = { status: 'idle' } | { status: 'loading' } | { status: 'done'; data: Data } | { status: 'error'; message: string }

const HINT = '←→ tokens/NFTs · ↑↓ scroll · r refresh · l look up an address'

/**
 * Balances of the active wallet, or of any address, ENS name or wallet looked
 * up with l: the native currency, ERC-20 tokens and NFTs.
 */
export function BalancesPanel() {
  const app = useAppState()
  const { active, setHint, setTyping } = usePanel()
  const [other, setOther] = useState<string>()
  const [looking, setLooking] = useState(false)
  const [tab, setTab] = useState<'tokens' | 'nfts'>('tokens')
  const [cursor, setCursor] = useState(0)
  const [state, setState] = useState<State>({ status: 'idle' })
  const [tick, setTick] = useState(0)
  // Ignore a slow earlier lookup that finishes after a newer one.
  const latest = useRef(0)
  const target = other ?? app.active?.address

  useEffect(() => setHint(looking ? undefined : other ? `${HINT} · b back to the wallet` : HINT), [looking, other, setHint])
  useEffect(() => setTyping(looking), [looking, setTyping])

  useEffect(() => {
    if (!target) return setState({ status: 'idle' })
    if (app.offline) return setState({ status: 'error', message: 'Offline mode is on, so balances are not loaded.' })
    const id = ++latest.current
    setState({ status: 'loading' })
    const lookup = app.lookup ?? getBalance
    ;(async () => {
      const native = await lookup({ target, chain: app.chain })
      const [tokens, nfts] = await Promise.all([
        getTokenBalances({ owner: native.address, chain: app.chain }).catch(() => []),
        getNftHoldings({ owner: native.address, chain: app.chain }).catch(() => []),
      ])
      if (id === latest.current) setState({ status: 'done', data: { native, tokens, nfts } })
    })().catch((e) => id === latest.current && setState({ status: 'error', message: errorText(e) }))
  }, [target, app.chain, app.offline, app.revision, app.lookup, tick])

  const rows = state.status === 'done' ? (tab === 'tokens' ? state.data.tokens.length : state.data.nfts.length) : 0
  useInput(
    (input, key) => {
      const moved = moveCursor(input, key, cursor, rows)
      if (moved !== undefined) return setCursor(moved)
      if (key.leftArrow || key.rightArrow) {
        setTab((t) => (t === 'tokens' ? 'nfts' : 'tokens'))
        return setCursor(0)
      }
      if (input === 'r') return setTick((n) => n + 1)
      if (input === 'l') return setLooking(true)
      if (input === 'b') return setOther(undefined)
    },
    { isActive: active && !looking },
  )

  if (looking) {
    return (
      <Form
        fields={[{ key: 'target', label: 'Address, ENS name or wallet', kind: 'text', placeholder: 'vitalik.eth' }]}
        onSubmit={(v) => {
          setOther((v.target ?? '').trim())
          setLooking(false)
        }}
        onCancel={() => setLooking(false)}
        submitLabel="Look up"
      />
    )
  }

  if (!target) return <Text dimColor>Select a wallet, or press l to look up any address.</Text>

  return (
    <Box flexDirection="column" gap={1}>
      {state.status === 'loading' && <Text dimColor>Looking up…</Text>}
      {state.status === 'error' && <Text color="red">{state.message}</Text>}
      {state.status === 'done' && (
        <>
          <Box flexDirection="column">
            {state.data.native.ensName ? <Text bold>{state.data.native.ensName}</Text> : !other && app.active ? <Text bold>{walletLabel(app.active)}</Text> : null}
            {/* Always the full address: truncated addresses invite address poisoning. */}
            <Text>{state.data.native.address}</Text>
            <Text color="green">
              {state.data.native.balance} {state.data.native.symbol}
              <Text dimColor> on {state.data.native.chain}</Text>
            </Text>
          </Box>
          <Text>
            <Text inverse={tab === 'tokens'}> Tokens ({state.data.tokens.length}) </Text> <Text inverse={tab === 'nfts'}> NFTs ({state.data.nfts.length}) </Text>
          </Text>
          {tab === 'tokens' ? (
            <ScrollList
              index={cursor}
              active={active}
              height={6}
              empty={<Text dimColor>No listed tokens held. Add others in the CLI: ethnym token add 0x…</Text>}
              items={state.data.tokens.map((t) => ({
                key: t.address,
                node: (
                  <Text>
                    {t.balance ?? 'error'} {t.symbol}
                    <Text dimColor>
                      {' '}
                      {t.name}
                      {t.verified ? ' ✓' : ' (added)'}
                    </Text>
                  </Text>
                ),
              }))}
            />
          ) : (
            <ScrollList
              index={cursor}
              active={active}
              height={6}
              empty={<Text dimColor>No NFTs found.</Text>}
              items={state.data.nfts.map((n) => ({
                key: n.address,
                node: (
                  <Text>
                    {n.name} <Text dimColor>{n.symbol}</Text> {n.tokenIds.length ? n.tokenIds.map((id) => `#${id}`).join(' ') : `${n.count ?? '--'} owned`}
                  </Text>
                ),
              }))}
            />
          )}
        </>
      )}
    </Box>
  )
}
