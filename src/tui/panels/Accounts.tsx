import { Box, Text } from 'ink'
import { useEffect, useRef, useState } from 'react'
import { DERIVATION_SCHEMES, pathLabel, templatePath } from '@/lib/wallet-meta'
import { type AccountActivity, type AccountBrowser, type AccountRow, accountActivity, parseTemplate, SCHEME_IDS, templateName } from '../../lib/accounts'
import type { ChainName } from '../../lib/chains'
import { Form, type FormValues } from '../components/Form'
import { usePanel } from '../state'
import { errorText, type Status, toneColor, track } from '../util'
import { useKeys } from '../keys'

const PAGE = 10

/** Shortens a balance for the table: at most 6 decimals, never in exponent form. */
function shortBalance(balance: string): string {
  const [whole, fraction = ''] = balance.split('.')
  const kept = fraction.slice(0, 6).replace(/0+$/, '')
  if (kept) return `${whole}.${kept}`
  return fraction && /[1-9]/.test(fraction) ? `<0.000001` : whole!
}

/**
 * Browses a secret phrase's accounts on a derivation path and saves the ones
 * picked: pages of 10 with balances and transaction counts on the app's
 * chain, the presets (standard, Ledger Live, Ledger legacy) or a path typed in.
 */
export function AccountExplorer({
  browser,
  chain,
  offline,
  onSaved,
  onClose,
}: {
  browser: AccountBrowser
  chain: ChainName
  offline: boolean
  onSaved: () => void
  onClose: () => void
}) {
  const { active, setHint } = usePanel()
  const [template, setTemplate] = useState(DERIVATION_SCHEMES.standard.template)
  const [start, setStart] = useState(0)
  const [rows, setRows] = useState<AccountRow[]>([])
  const [activity, setActivity] = useState<Record<string, AccountActivity | 'loading' | 'failed'>>({})
  const [cursor, setCursor] = useState(0)
  const [picked, setPicked] = useState<Set<string>>(new Set())
  const [form, setForm] = useState<'goto' | 'custom'>()
  const [busy, setBusy] = useState<string>()
  const [status, setStatus] = useState<Status>()
  const request = useRef(0)
  const single = !template.includes('{n}')

  useEffect(
    () =>
      setHint(
        form
          ? undefined
          : `↑↓ move · space pick · enter save${picked.size ? ` ${picked.size} picked` : ' this one'} · ←→ page · g go to · p path · c custom path · esc back`,
      ),
    [form, picked.size, setHint],
  )

  // The page's addresses come from the phrase at once; balances follow from the network.
  useEffect(() => {
    const id = ++request.current
    browser
      .page(template, start, PAGE)
      .then((page) => {
        if (id !== request.current) return
        setRows(page)
        setCursor((c) => Math.min(c, page.length - 1))
        if (offline) return
        setActivity((a) => ({ ...a, ...Object.fromEntries(page.filter((r) => !a[r.address]).map((r) => [r.address, 'loading' as const])) }))
        accountActivity(
          page.map((r) => r.address),
          chain,
        )
          .then((found) => setActivity((a) => ({ ...a, ...Object.fromEntries(found.map((f) => [f.address, f])) })))
          .catch(() => setActivity((a) => ({ ...a, ...Object.fromEntries(page.map((r) => [r.address, 'failed' as const])) })))
      })
      .catch((e) => setStatus({ tone: 'error', text: errorText(e) }))
  }, [browser, template, start, chain, offline])

  const usePath = (next: string) => {
    setTemplate(next)
    setStart(0)
    setCursor(0)
  }

  const save = async () => {
    const paths = picked.size ? [...picked] : rows[cursor] && !rows[cursor].saved ? [rows[cursor].path] : []
    if (!paths.length) return setStatus({ tone: 'error', text: 'That account is already saved. Space picks others.' })
    try {
      const added = await track(setBusy, `Saving ${paths.length === 1 ? 'the account' : `${paths.length} accounts`}…`, () => browser.save(paths))
      setPicked(new Set())
      setStatus({ tone: 'ok', text: added.length ? `Saved ${added.map((a) => a.label).join(', ')}. ${added.at(-1)!.label} is selected.` : 'Already saved.' })
      // Read the page again, for what's saved now.
      const id = ++request.current
      const page = await browser.page(template, start, PAGE)
      if (id === request.current) setRows(page)
      onSaved()
    } catch (e) {
      setStatus({ tone: 'error', text: errorText(e) })
    } finally {
      setBusy(undefined)
    }
  }

  useKeys(
    (input, key) => {
      if (key.escape) return onClose()
      if (key.upArrow || input === 'k') return setCursor((c) => Math.max(0, c - 1))
      if (key.downArrow || input === 'j') return setCursor((c) => Math.min(rows.length - 1, c + 1))
      setStatus(undefined)
      if ((key.rightArrow || input === ']') && !single) return setStart((s) => s + PAGE)
      if ((key.leftArrow || input === '[') && !single) return setStart((s) => Math.max(0, s - PAGE))
      if (input === ' ') {
        const row = rows[cursor]
        if (!row) return
        if (row.saved) return setStatus({ tone: 'info', text: `Already saved as ${row.saved}` })
        return setPicked((p) => {
          const next = new Set(p)
          if (!next.delete(row.path)) next.add(row.path)
          return next
        })
      }
      if (key.return) return void save()
      if (input === 'p') {
        const presets = SCHEME_IDS.map((id) => DERIVATION_SCHEMES[id].template)
        return usePath(presets[(presets.indexOf(template) + 1) % presets.length]!)
      }
      if (input === 'c') return setForm('custom')
      if (input === 'g' && !single) return setForm('goto')
    },
    { isActive: active && !form && !busy },
  )

  if (form) {
    const submit = (v: FormValues) => {
      try {
        if (form === 'custom') usePath(parseTemplate(v.path))
        else {
          const number = Number.parseInt(v.number ?? '', 10)
          if (!(number >= 1)) throw new Error('Type an account number: 1 is the first')
          templatePath(template, number - 1)
          setStart(number - 1)
          setCursor(0)
        }
        setForm(undefined)
      } catch (e) {
        setStatus({ tone: 'error', text: errorText(e) })
      }
    }
    return (
      <Box flexDirection="column" gap={1}>
        <Text bold>{form === 'custom' ? 'A derivation path of your own' : 'Go to an account'}</Text>
        {form === 'custom' && (
          <Text dimColor>Put {'{n}'} where the account number goes, like m/44'/60'/1'/0/{'{n}'}. A path without it is one account.</Text>
        )}
        <Form
          key={form}
          fields={[
            form === 'custom'
              ? { key: 'path', label: 'Path', kind: 'text', placeholder: "m/44'/60'/0'/0/{n}" }
              : { key: 'number', label: 'Account number (1 is the first)', kind: 'text' },
          ]}
          initial={form === 'custom' ? { path: template } : {}}
          onSubmit={submit}
          onCancel={() => setForm(undefined)}
          error={status?.tone === 'error' ? status.text : undefined}
          submitLabel="Go"
        />
      </Box>
    )
  }

  const symbol = Object.values(activity).find((a): a is AccountActivity => typeof a === 'object')?.symbol ?? ''
  return (
    <Box flexDirection="column" gap={1}>
      <Box flexDirection="column">
        <Text bold>More accounts of {browser.wallet.name}</Text>
        <Text>
          Path <Text color="cyan">{templateName(template)}</Text> <Text dimColor>{template}</Text>
          <Text dimColor>{single ? '' : `  ·  accounts ${start + 1}-${start + rows.length}`}</Text>
        </Text>
        <Text dimColor>{offline ? 'Offline: no balances.' : `Balances and sent transactions on ${chain}.`}</Text>
      </Box>
      <Box flexDirection="column">
        {rows.map((row, i) => {
          const found = activity[row.address]
          const used = typeof found === 'object' && (found.transactions > 0 || found.wei !== '0')
          return (
            <Text key={row.path} inverse={i === cursor && active}>
              {row.saved ? <Text color="green">✓ </Text> : picked.has(row.path) ? <Text color="yellow">● </Text> : '○ '}
              {(pathLabel(row.path) || 'Account 1').padEnd(single ? 0 : 16)} {row.address}
              {offline ? null : (
                <Text dimColor={!used}>
                  {'  '}
                  {found === 'loading' || found === undefined
                    ? '…'
                    : found === 'failed'
                      ? 'balance unavailable'
                      : `${shortBalance(found.balance)} ${symbol} · ${found.transactions} sent`}
                </Text>
              )}
              {row.saved ? <Text dimColor>{row.saved === row.label ? ' saved' : ` saved as ${row.saved}`}</Text> : null}
            </Text>
          )
        })}
      </Box>
      {busy && <Text color="yellow">{busy}</Text>}
      {status && <Text color={toneColor[status.tone]}>{status.text}</Text>}
    </Box>
  )
}
