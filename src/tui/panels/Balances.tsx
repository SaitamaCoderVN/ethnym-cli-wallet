import { Box, Text } from 'ink'
import { useEffect, useState } from 'react'
import { useLoad } from '../data'
import { walletLabel } from '@/lib/wallet-meta'
import {
  addCustomNft,
  addCustomToken,
  getNftHoldings,
  getTokenBalances,
  type NftHolding,
  removeCustomNft,
  removeCustomToken,
  type TokenBalance,
} from '../../lib/assets'
import { type Balance, getBalance } from '../../lib/balance'
import { Form } from '../components/Form'
import { moveCursor, ScrollList } from '../components/ScrollList'
import { usePanel, useAppState } from '../state'
import { withProgress } from '../../lib/progress'
import { Busy } from '../components/Spinner'
import { errorText, type Status, toneColor, track } from '../util'
import { useKeys } from '../keys'

type Data = { native: Balance; tokens: TokenBalance[]; nfts: NftHolding[] }
type State = { status: 'idle' } | { status: 'loading'; message: string } | { status: 'done'; data: Data } | { status: 'error'; message: string }

const HINT = '←→ tokens/NFTs · ↑↓ scroll · r refresh · l look up an address · a add · x remove an added one'

/**
 * Balances of the active wallet, or of any address, ENS name or wallet looked
 * up with l: the native currency, ERC-20 tokens and NFTs.
 */
export function BalancesPanel() {
  const app = useAppState()
  const { active, setHint, setTyping } = usePanel()
  const [other, setOther] = useState<string>()
  const [looking, setLooking] = useState(false)
  const [adding, setAdding] = useState(false)
  const [status, setStatus] = useState<Status>()
  const [busy, setBusy] = useState<string>()
  const [tab, setTab] = useState<'tokens' | 'nfts'>('tokens')
  const [cursor, setCursor] = useState(0)
  const [tick, setTick] = useState(0)
  const target = other ?? app.active?.address
  // What the lookup says it's doing, for the lookup it came from.
  const [progress, setProgress] = useState<{ lookup: string; message: string }>()
  const scope = `${target}:${app.chain}:${tick}`
  const lookupNow = `${scope}#${app.revision}`
  const balances = useLoad(
    scope,
    async (): Promise<{ ok: true; data: Data } | { ok: false; message: string }> => {
      if (!target) return { ok: false, message: 'No wallet' }
      const at = lookupNow
      const lookup = app.lookup ?? getBalance
      try {
        const data = await withProgress(
          (message) => setProgress({ lookup: at, message }),
          async () => {
            const native = await lookup({ target, chain: app.chain })
            const [tokens, nfts] = await Promise.all([
              getTokenBalances({ owner: native.address, chain: app.chain }).catch(() => []),
              getNftHoldings({ owner: native.address, chain: app.chain }).catch(() => []),
            ])
            return { native, tokens, nfts }
          },
        )
        return { ok: true, data }
      } catch (e) {
        return { ok: false, message: errorText(e) }
      }
    },
    { skip: !target || app.offline },
  )
  const state: State = !target
    ? { status: 'idle' }
    : app.offline
      ? { status: 'error', message: 'Offline mode is on, so balances are not loaded.' }
      : balances.loading || !balances.data
        ? { status: 'loading', message: progress?.lookup === lookupNow ? progress.message : `Getting balances on ${app.chain}…` }
        : balances.data.ok
          ? { status: 'done', data: balances.data.data }
          : { status: 'error', message: balances.data.message }

  useEffect(() => setHint(looking || adding ? undefined : other ? `${HINT} · b back to the wallet` : HINT), [looking, adding, other, setHint])
  useEffect(() => setTyping(looking || adding), [looking, adding, setTyping])

  const rows = state.status === 'done' ? (tab === 'tokens' ? state.data.tokens.length : state.data.nfts.length) : 0
  useKeys(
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
      if (input === 'a') {
        setStatus(undefined)
        return setAdding(true)
      }
      if (input === 'x' && state.status === 'done') {
        const item = tab === 'tokens' ? state.data.tokens[cursor] : state.data.nfts[cursor]
        if (!item?.custom) return setStatus({ tone: 'error', text: 'Only tokens and collections you added can be removed' })
        const remove = tab === 'tokens' ? removeCustomToken : removeCustomNft
        remove(app.chain, item.address).then(
          () => {
            setStatus({ tone: 'ok', text: `Removed ${item.name} from Balances. a adds it again, by its contract address.` })
            setCursor(0)
            app.refresh()
          },
          (e) => setStatus({ tone: 'error', text: errorText(e) }),
        )
      }
    },
    { isActive: active && !looking && !adding },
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

  if (adding) {
    const what = tab === 'tokens' ? 'token' : 'NFT collection (ERC-721)'
    return (
      <Box flexDirection="column" gap={1}>
        <Text bold>Add a {what} on {app.chain}</Text>
        <Form
          fields={[{ key: 'address', label: 'Contract address', kind: 'text' }]}
          onSubmit={async (v) => {
            try {
              const added = await track<{ name: string; symbol: string }>(setBusy, 'Reading the contract…', () =>
                tab === 'tokens' ? addCustomToken(app.chain, v.address ?? '') : addCustomNft(app.chain, v.address ?? ''),
              )
              setStatus({ tone: 'ok', text: `Added ${added.name} (${added.symbol}): it shows in Balances from now on. x removes it.` })
              setAdding(false)
              app.refresh()
            } catch (e) {
              setStatus({ tone: 'error', text: errorText(e) })
            } finally {
              setBusy(undefined)
            }
          }}
          onCancel={() => setAdding(false)}
          busy={busy}
          error={status?.tone === 'error' ? status.text : undefined}
          submitLabel="Add"
        />
      </Box>
    )
  }

  if (!target) return <Text dimColor>Select a wallet, or press l to look up any address.</Text>

  return (
    <Box flexDirection="column" gap={1}>
      {state.status === 'loading' && <Busy message={state.message} />}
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
              empty={<Text dimColor>No listed tokens held. a adds another token.</Text>}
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
              empty={<Text dimColor>No NFTs found. a adds a collection.</Text>}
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
      {status && <Text color={toneColor[status.tone]}>{status.text}</Text>}
    </Box>
  )
}
