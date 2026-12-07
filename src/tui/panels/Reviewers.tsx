import { Box, Text } from 'ink'
import { useEffect, useState } from 'react'
import { useLoad } from '../data'
import { reviewersText } from '../../lib/explain'
import { addAttester, removeAttester, trustedAttesters } from '../../lib/settings-store'
import { Form, type FormValues } from '../components/Form'
import { moveCursor, ScrollList } from '../components/ScrollList'
import { usePanel } from '../state'
import { errorText, type Status, toneColor } from '../util'
import { useKeys } from '../keys'

/** Clear signing: whose reviews make a description from the registry "reviewed" (settings-store.ts). */
export function ReviewersPanel() {
  const { active, setHint } = usePanel()
  const [tick, setTick] = useState(0)
  const reviewers = useLoad(String(tick), trustedAttesters).data ?? []
  const [cursor, setCursor] = useState(0)
  const [mode, setMode] = useState<'view' | 'add'>('view')
  const [status, setStatus] = useState<Status>()

  useEffect(() => setHint(mode === 'view' ? `↑↓ move · a trust another reviewer${reviewers.length ? ' · x stop trusting this one' : ''}` : undefined), [setHint, mode, reviewers.length])

  const act = async (run: () => Promise<string>) => {
    try {
      setStatus({ tone: 'ok', text: await run() })
      setMode('view')
      setTick((t) => t + 1)
    } catch (e) {
      setStatus({ tone: 'error', text: errorText(e) })
    }
  }

  useKeys(
    (input, key) => {
      const moved = moveCursor(input, key, cursor, reviewers.length)
      if (moved !== undefined) return setCursor(moved)
      if (input === 'a') return (setStatus(undefined), setMode('add'))
      const reviewer = reviewers[cursor]
      if (input === 'x' && reviewer) {
        return act(async () => {
          await removeAttester(reviewer.address)
          setCursor(0)
          return `Reviews by ${reviewer.name} (${reviewer.address}) no longer count. ${reviewersText(await trustedAttesters())}`
        })
      }
    },
    { isActive: active && mode === 'view' },
  )

  if (mode === 'add') {
    const submit = (v: FormValues) =>
      act(async () => {
        const added = await addAttester(v.address ?? '', v.name ?? '')
        return `Descriptions that ${added.name} (${added.address}) reviewed now show as reviewed.`
      })
    return (
      <Box flexDirection="column" gap={1}>
        <Text bold>Trust another reviewer</Text>
        <Text dimColor>Only one you'd trust to check a contract for you: what it reviews shows as reviewed.</Text>
        <Form
          fields={[
            { key: 'address', label: 'The address that signs its reviews', kind: 'text', placeholder: '0x…' },
            { key: 'name', label: 'Its name', kind: 'text', placeholder: 'Cyfrin' },
          ]}
          onSubmit={submit}
          onCancel={() => setMode('view')}
          error={status?.tone === 'error' ? status.text : undefined}
          submitLabel="Trust it"
        />
      </Box>
    )
  }

  return (
    <Box flexDirection="column" gap={1}>
      <Text dimColor>
        Before you sign a contract call, ethnym says what it does from its description in the Ethereum Foundation's clear-signing registry. Anyone can add one, so a
        description shows as reviewed only if a reviewer here checked it.
      </Text>
      <ScrollList
        index={cursor}
        active={active}
        empty={<Text color="yellow">No reviewers: every description shows as unreviewed. a adds one.</Text>}
        items={reviewers.map((r) => ({
          key: r.address,
          node: (
            <Box flexDirection="column">
              <Text>{r.name}</Text>
              <Text dimColor>{r.address}</Text>
            </Box>
          ),
        }))}
      />
      {status && <Text color={toneColor[status.tone]}>{status.text}</Text>}
    </Box>
  )
}
