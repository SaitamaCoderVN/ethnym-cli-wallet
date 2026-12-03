import { Box, Text, useInput } from 'ink'
import { useEffect, useState } from 'react'
import type { RpcEntry } from '@/types/setting'
import { isPasskeyWallet, needsPassword, walletLabel } from '@/lib/wallet-meta'
import { accountPrivateKey } from '../../lib/account-key'
import { agentRequest, ensureAgent, unwrap } from '../../lib/agent/client'
import type { AgentKey } from '../../lib/agent/protocol'
import { chainNames, chains, defaultRpcUrl } from '../../lib/chains'
import { activeRpcFor, addRpc, loadSettings, removeRpc, resetRpc, useRpc } from '../../lib/settings-store'
import { linkSshKey, listSshLinks, pickSshKey, type SshLinkSummary, unlinkSshKey } from '../../lib/ssh-link'
import { Form, type FormValues } from '../components/Form'
import { Menu } from '../components/Menu'
import { moveCursor, ScrollList } from '../components/ScrollList'
import { usePanel, useAppState } from '../state'
import { ANSWER_TEXT, previewConfirmDialog } from '../../lib/agent/preview'
import { type ConfirmPrefs, type ConfirmStyle, confirmPrefs, setConfirmPrefs } from '../../lib/settings-store'
import { type TouchIdStatus, touchIdStatus } from '../../lib/touchid'
import { linkTouchId, listTouchIdLinks, type TouchIdLinkSummary, unlinkTouchId } from '../../lib/touchid-link'
import { BLANK_FOR_TOUCH_ID, errorText, knownPassword, passwordFor, type Status, toneColor, track } from '../util'

/** The default chain, and offline mode. */
export function NetworkPanel() {
  const app = useAppState()
  const { active, setHint } = usePanel()
  useEffect(() => setHint('↑↓ move · enter use this chain · f offline mode on/off'), [setHint])
  useInput(
    (input) => {
      if (input === 'f') app.setOffline(!app.offline)
    },
    { isActive: active },
  )
  return (
    <Box flexDirection="column" gap={1}>
      <Menu
        items={chainNames.map((name) => ({ label: name === app.chain ? `${name} (current)` : name, value: name }))}
        initialIndex={chainNames.indexOf(app.chain)}
        active={active}
        onSelect={(name) => app.setChain(name)}
      />
      <Text>
        Offline mode: {app.offline ? <Text color="yellow">on</Text> : 'off'}
        <Text dimColor> (f) {app.offline ? 'no network requests; sends are signed, not sent' : ''}</Text>
      </Text>
    </Box>
  )
}

/** Custom RPCs for the current chain. */
export function RpcPanel() {
  const app = useAppState()
  const { active, setHint } = usePanel()
  const [rpcs, setRpcs] = useState<RpcEntry[]>([])
  const [current, setCurrent] = useState<RpcEntry | null>(null)
  const [cursor, setCursor] = useState(0)
  const [adding, setAdding] = useState(false)
  const [status, setStatus] = useState<Status>()
  const [busy, setBusy] = useState<string>()
  const chainId = chains[app.chain].id

  useEffect(() => setHint(adding ? undefined : 'enter use · a add · x remove · d back to the default'), [adding, setHint])
  useEffect(() => {
    loadSettings().then((s) => {
      setRpcs(s.rpcList.filter((r) => r.chainId === chainId))
      setCurrent(activeRpcFor(s, chainId))
    })
  }, [chainId, app.revision])

  const act = async (run: () => Promise<string>) => {
    try {
      setStatus({ tone: 'ok', text: await run() })
      app.refresh()
    } catch (e) {
      setStatus({ tone: 'error', text: errorText(e) })
    }
  }

  useInput(
    (input, key) => {
      const moved = moveCursor(input, key, cursor, rpcs.length)
      if (moved !== undefined) return setCursor(moved)
      const rpc = rpcs[cursor]
      if (input === 'a') return setAdding(true)
      if (input === 'd') return act(async () => (await resetRpc(app.chain), `${app.chain} uses rpc.zxstim.com again`))
      if (key.return && rpc) return act(async () => (await useRpc(rpc.id), `${app.chain} now uses ${rpc.name ?? rpc.url}`))
      if (input === 'x' && rpc) return act(async () => (await removeRpc(rpc.id), `Removed ${rpc.name ?? rpc.url}`))
    },
    { isActive: active && !adding },
  )

  if (adding) {
    const submit = async (v: FormValues) => {
      try {
        const entry = await track(setBusy, 'Saving the RPC…', () => addRpc({ url: v.url ?? '', name: v.name, chain: app.chain }))
        setStatus({ tone: 'ok', text: `Saved ${entry.name ?? entry.url}. Enter on it to use it.` })
        setAdding(false)
        app.refresh()
      } catch (e) {
        setStatus({ tone: 'error', text: errorText(e) })
      } finally {
        setBusy(undefined)
      }
    }
    return (
      <Box flexDirection="column" gap={1}>
        <Text bold>New RPC for {app.chain}</Text>
        <Form
          fields={[
            { key: 'url', label: 'URL (http or https)', kind: 'text' },
            { key: 'name', label: 'Name', kind: 'text', optional: true, placeholder: 'Alchemy' },
          ]}
          onSubmit={submit}
          onCancel={() => setAdding(false)}
          busy={busy}
          error={status?.tone === 'error' ? status.text : undefined}
          submitLabel="Save"
        />
      </Box>
    )
  }

  return (
    <Box flexDirection="column" gap={1}>
      <Box flexDirection="column">
        <Text>
          {app.chain} uses <Text color="cyan">{current?.name ?? (current ? 'custom' : 'default')}</Text>
        </Text>
        <Text dimColor>{current?.url ?? defaultRpcUrl(app.chain)}</Text>
      </Box>
      <ScrollList
        index={cursor}
        active={active}
        height={4}
        empty={<Text dimColor>No saved RPCs for {app.chain}. a adds one.</Text>}
        items={rpcs.map((r) => ({
          key: r.id,
          node: (
            <Text>
              {r.name ?? 'custom'} <Text dimColor>{r.url}</Text>
              {current?.id === r.id ? <Text color="green"> ✓</Text> : null}
            </Text>
          ),
        }))}
      />
      {status && <Text color={toneColor[status.tone]}>{status.text}</Text>}
    </Box>
  )
}

const DURATIONS = [
  { label: '15 min', value: '900' },
  { label: '1 hour', value: '3600' },
  { label: '8 hours', value: '28800' },
  { label: 'Until locked', value: '0' },
]

const MAC = process.platform === 'darwin'
/** The confirmation styles, in the order s cycles through them. Touch ID is macOS only. */
const STYLES: ConfirmStyle[] = MAC ? ['dialog', 'alert', 'touchid'] : ['dialog', 'alert']

/** Unlocking: the ethnym agent, ssh-agent links, and Touch ID links. */
export function UnlockPanel() {
  const app = useAppState()
  const { active, setHint } = usePanel()
  const [keys, setKeys] = useState<AgentKey[] | null>(null)
  const [links, setLinks] = useState<SshLinkSummary[]>([])
  const [touchLinks, setTouchLinks] = useState<TouchIdLinkSummary[]>([])
  const [touch, setTouch] = useState<TouchIdStatus>()
  const [mode, setMode] = useState<'view' | 'unlock' | 'link' | 'touchid'>('view')
  const [status, setStatus] = useState<Status>()
  const [busy, setBusy] = useState<string>()
  const [known, setKnown] = useState<string>()
  const [tick, setTick] = useState(0)
  const wallet = app.stored

  const [prefs, setPrefs] = useState<ConfirmPrefs>()
  useEffect(() => {
    confirmPrefs().then(setPrefs)
  }, [tick])
  useEffect(
    () =>
      setHint(
        mode === 'view'
          ? `u unlock the selected wallet · l lock all · k link an SSH key · K unlink${MAC ? ' · t link Touch ID · T unlink' : ''} · d enter-key default · s style · p preview`
          : undefined,
      ),
    [mode, setHint],
  )
  useEffect(() => {
    listSshLinks().then(setLinks)
    if (MAC) {
      listTouchIdLinks().then(setTouchLinks)
      touchIdStatus().then(setTouch)
    }
    if (wallet) knownPassword(wallet).then(setKnown)
    if (process.platform === 'win32') return setKeys([])
    agentRequest({ type: 'status' })
      .then((s) => setKeys(s?.ok ? (s.keys ?? []) : []))
      .catch(() => setKeys([]))
  }, [tick, app.revision, wallet])
  const touchLinked = Boolean(wallet && touchLinks.some((l) => l.address.toLowerCase() === wallet.address.toLowerCase()))

  const act = async (first: string, run: () => Promise<string>) => {
    try {
      setStatus({ tone: 'ok', text: await track(setBusy, first, run) })
      setMode('view')
      setTick((t) => t + 1)
    } catch (e) {
      setStatus({ tone: 'error', text: errorText(e) })
    } finally {
      setBusy(undefined)
    }
  }

  useInput(
    (input) => {
      if (input === 'd' && prefs) return act('Saving…', async () => (await setConfirmPrefs({ defaultButton: prefs.defaultButton === 'deny' ? 'sign' : 'deny' }), 'Saved'))
      if (input === 's' && prefs) {
        const style = STYLES[(STYLES.indexOf(prefs.style) + 1) % STYLES.length]!
        return act('Saving…', async () => (await setConfirmPrefs({ style }), style === 'touchid' ? 'Saved: Touch ID approves each signature' : 'Saved'))
      }
      if (input === 'p') return act('Showing the dialog on your desktop…', async () => ANSWER_TEXT[await previewConfirmDialog()])
      if (input === 'l') return act('Locking everything…', async () => (await agentRequest({ type: 'remove-all' }), 'Locked everything'))
      const needsWallet = input === 'u' || input === 'k' || (MAC && input === 't')
      if (!wallet) return needsWallet ? setStatus({ tone: 'error', text: 'Select a saved wallet first' }) : undefined
      if (isPasskeyWallet(wallet) && needsWallet) return setStatus({ tone: 'error', text: 'Passkey wallets only unlock in the web wallet' })
      if (input === 'u') return setMode('unlock')
      if (input === 'k') return setMode('link')
      if (input === 'K') return act('Removing the SSH link…', async () => ((await unlinkSshKey(wallet)) ? `Unlinked ${walletLabel(wallet)}` : 'It had no SSH link'))
      if (MAC && input === 't') {
        return touch?.available ? setMode('touchid') : setStatus({ tone: 'error', text: touch?.reason ?? "Touch ID isn't available" })
      }
      if (MAC && input === 'T') {
        return act('Removing the Touch ID link…', async () => ((await unlinkTouchId(wallet)) ? `Removed ${walletLabel(wallet)}'s Touch ID link` : 'It had no Touch ID link'))
      }
    },
    { isActive: active && mode === 'view' && !busy },
  )

  if (wallet && mode !== 'view') {
    const asks = needsPassword(wallet) && known === undefined
    // Unlocking can leave the field blank for Touch ID; linking always takes the password itself.
    const blankForTouchId = mode === 'unlock' && touchLinked
    const fields = [
      ...(asks
        ? [{ key: 'password', label: `Password for ${walletLabel(wallet)}${blankForTouchId ? BLANK_FOR_TOUCH_ID : ''}`, kind: 'secret' as const, optional: blankForTouchId }]
        : []),
      ...(mode === 'touchid'
        ? [
            {
              key: 'mac',
              label: "Also accept an Apple Watch or the Mac's password (when Touch ID can't be reached)",
              kind: 'choice' as const,
              options: [
                { label: 'No', value: 'no' },
                { label: 'Yes', value: 'yes' },
              ],
            },
          ]
        : mode === 'unlock'
        ? [
            { key: 'for', label: 'For', kind: 'choice' as const, options: DURATIONS },
            {
              key: 'confirm',
              label: 'Confirm each signature in a desktop dialog',
              kind: 'choice' as const,
              options: [
                { label: 'No', value: 'no' },
                { label: 'Yes', value: 'yes' },
              ],
            },
          ]
        : [{ key: 'key', label: 'SSH key fingerprint or comment (blank: the only usable one)', kind: 'text' as const, optional: true }]),
    ]
    const submit = (v: FormValues) =>
      act(mode === 'link' ? 'Linking to your SSH key…' : mode === 'touchid' ? 'Linking to Touch ID…' : `Unlocking ${walletLabel(wallet)}…`, async () => {
        const password = !needsPassword(wallet) ? '' : asks ? await passwordFor(wallet, v.password, undefined) : (known ?? '')
        if (mode === 'touchid') {
          const link = await linkTouchId(wallet, password, { allowMacPassword: v.mac === 'yes' })
          return `Linked ${link.label} to Touch ID: unlocking it now takes a finger`
        }
        if (mode === 'link') {
          const link = await linkSshKey(wallet, password, await pickSshKey(v.key || undefined))
          return `Linked ${link.label} to ${link.key.comment || link.key.fingerprint}`
        }
        const privateKey = await accountPrivateKey(wallet, password)
        await ensureAgent()
        const seconds = Number(v.for)
        unwrap(
          await agentRequest({
            type: 'add',
            address: wallet.address as `0x${string}`,
            label: walletLabel(wallet),
            privateKey,
            lifetimeSeconds: seconds || null,
            confirm: v.confirm === 'yes',
          }),
        )
        return `Unlocked ${walletLabel(wallet)} for agents`
      })
    return (
      <Box flexDirection="column" gap={1}>
        <Text bold>
          {mode === 'unlock'
            ? `Unlock ${walletLabel(wallet)} in the ethnym agent`
            : mode === 'touchid'
              ? `Link ${walletLabel(wallet)} to Touch ID`
              : `Link ${walletLabel(wallet)} to a key in your ssh-agent`}
        </Text>
        <Form key={mode} fields={fields} initial={{ for: '3600' }} onSubmit={submit} onCancel={() => setMode('view')} busy={busy} error={status?.tone === 'error' ? status.text : undefined} />
      </Box>
    )
  }

  return (
    <Box flexDirection="column" gap={1}>
      <Box flexDirection="column">
        <Text bold>ethnym agent</Text>
        {keys === null ? (
          <Text dimColor>…</Text>
        ) : keys.length === 0 ? (
          <Text dimColor>{process.platform === 'win32' ? 'Not available on Windows yet.' : 'Not running: nothing is unlocked.'}</Text>
        ) : (
          keys.map((k) => (
            <Text key={k.address}>
              {k.label} <Text dimColor>{k.expiresAt ? `until ${new Date(k.expiresAt).toLocaleTimeString()}` : 'until locked'}{k.confirm ? ' · confirms each signature' : ''}</Text>
            </Text>
          ))
        )}
      </Box>
      {prefs && (
        <Box flexDirection="column">
          <Text bold>Confirmation dialog</Text>
          {prefs.style === 'touchid' ? (
            <Text>
              <Text color="green">Touch ID</Text> approves each signature<Text dimColor> (s) · p preview</Text>
            </Text>
          ) : (
            <Text>
              Enter presses <Text color={prefs.defaultButton === 'sign' ? 'yellow' : 'green'}>{prefs.defaultButton === 'sign' ? 'Sign' : 'Deny'}</Text>
              <Text dimColor> (d)</Text> · {prefs.style} style<Text dimColor> (s) · p preview</Text>
            </Text>
          )}
        </Box>
      )}
      <Box flexDirection="column">
        <Text bold>ssh-agent links</Text>
        {links.length === 0 ? (
          <Text dimColor>None.</Text>
        ) : (
          links.map((l) => (
            <Text key={`${l.address}${l.key.fingerprint}`}>
              {l.label} <Text dimColor>→ {l.key.comment || l.key.fingerprint}</Text>
            </Text>
          ))
        )}
      </Box>
      {MAC && (
        <Box flexDirection="column">
          <Text bold>Touch ID links</Text>
          {touchLinks.length === 0 ? (
            <Text dimColor>{touch?.reason ?? 'None.'}</Text>
          ) : (
            touchLinks.map((l) => (
              <Text key={l.address}>
                {l.label} <Text dimColor>{l.allowMacPassword ? '→ Touch ID or the Mac password' : '→ Touch ID'}</Text>
              </Text>
            ))
          )}
        </Box>
      )}
      {busy && <Text color="yellow">{busy}</Text>}
      {status && <Text color={toneColor[status.tone]}>{status.text}</Text>}
    </Box>
  )
}
