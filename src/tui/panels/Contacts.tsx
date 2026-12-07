import { Box, Text } from 'ink'
import { useEffect, useState } from 'react'
import { useLoad } from '../data'
import type { Contact } from '@/types/contact'
import { chainList } from '../../lib/chains'
import { addContact, removeContact, searchContacts } from '../../lib/contacts'
import { Form, type FormValues } from '../components/Form'
import { moveCursor, ScrollList } from '../components/ScrollList'
import { usePanel, useAppState } from '../state'
import { errorText, type Status, toneColor, track } from '../util'
import { useKeys } from '../keys'

const HINT = '↑↓ move · a add · / search · x delete'

/** The address book: search, add (ENS resolved on adding) and delete. */
const NO_CONTACTS: Contact[] = []

export function ContactsPanel() {
  const app = useAppState()
  const { active, setHint } = usePanel()
  const [mode, setMode] = useState<'list' | 'add' | 'search'>('list')
  const [query, setQuery] = useState('')
  const contacts = useLoad(query, () => searchContacts(query)).data ?? NO_CONTACTS
  const [cursor, setCursor] = useState(0)
  const [confirming, setConfirming] = useState<string>()
  const [status, setStatus] = useState<Status>()
  const [busy, setBusy] = useState<string>()
  const [error, setError] = useState<string>()

  useEffect(() => setHint(mode === 'list' ? HINT : undefined), [mode, setHint])

  useKeys(
    async (input, key) => {
      const moved = moveCursor(input, key, cursor, contacts.length)
      if (moved !== undefined) {
        setConfirming(undefined)
        return setCursor(moved)
      }
      if (input === 'a') return setMode('add')
      if (input === '/') return setMode('search')
      if (input === 'x') {
        const contact = contacts[cursor]
        if (!contact) return
        if (confirming !== contact.id) {
          setConfirming(contact.id)
          return setStatus({ tone: 'info', text: `Delete ${contact.name}? Press x again.` })
        }
        await removeContact(contact.id)
        setConfirming(undefined)
        setStatus({ tone: 'ok', text: `Deleted ${contact.name} (${contact.address}) from the address book.` })
        setCursor((c) => Math.max(0, c - 1))
        app.refresh()
      }
    },
    { isActive: active && mode === 'list' },
  )

  if (mode === 'search') {
    return (
      <Form
        fields={[{ key: 'q', label: 'Search names, addresses, tags and notes', kind: 'text', optional: true }]}
        initial={{ q: query }}
        onSubmit={(v) => {
          setQuery(v.q ?? '')
          setCursor(0)
          setMode('list')
        }}
        onCancel={() => setMode('list')}
        submitLabel="Search"
      />
    )
  }

  if (mode === 'add') {
    const submit = async (v: FormValues) => {
      setError(undefined)
      try {
        const chain = (v.chain ?? '').trim()
        if (chain && !/^\d+$/.test(chain)) throw new Error('Chain must be a numeric chain ID')
        const added = await track(setBusy, `Adding ${(v.name ?? '').trim()}…`, () => addContact({
          name: v.name ?? '',
          address: v.address ?? '',
          chain: chain ? Number(chain) : null,
          tags: (v.tags ?? '').split(','),
          note: v.note,
        }))
        setStatus({ tone: 'ok', text: `Added ${added.name} (${added.address}) to the address book. Send takes the name in place of the address.` })
        setMode('list')
        app.refresh()
      } catch (e) {
        setError(errorText(e))
      } finally {
        setBusy(undefined)
      }
    }
    return (
      <Box flexDirection="column" gap={1}>
        <Text bold>New contact</Text>
        <Form
          fields={[
            { key: 'name', label: 'Name', kind: 'text' },
            { key: 'address', label: 'Address or ENS name (resolved now)', kind: 'text' },
            { key: 'chain', label: 'Chain id (blank: any chain)', kind: 'text', optional: true },
            { key: 'tags', label: 'Tags, comma-separated', kind: 'text', optional: true },
            { key: 'note', label: 'Note', kind: 'text', optional: true },
          ]}
          onSubmit={submit}
          onCancel={() => setMode('list')}
          busy={busy}
          error={error}
          submitLabel="Add"
        />
      </Box>
    )
  }

  return (
    <Box flexDirection="column" gap={1}>
      {query && <Text dimColor>Matching "{query}" (/ to change)</Text>}
      <ScrollList
        index={cursor}
        active={active}
        height={5}
        empty={<Text dimColor>{query ? 'No contacts match.' : 'No contacts yet. Press a to add one.'}</Text>}
        items={contacts.map((c) => ({
          key: c.id,
          node: (
            <Box flexDirection="column">
              <Text bold>
                {c.name}
                {c.chain !== null && <Text dimColor> · {chainList.find((x) => x.id === c.chain)?.name ?? `chain ${c.chain}`}</Text>}
              </Text>
              <Text>{c.address}</Text>
              {(c.metadata.note || c.metadata.tags.length > 0) && (
                <Text dimColor>
                  {[c.metadata.note, c.metadata.tags.map((t) => `#${t}`).join(' ')].filter(Boolean).join(' · ')}
                </Text>
              )}
            </Box>
          ),
        }))}
      />
      {status && <Text color={toneColor[status.tone]}>{status.text}</Text>}
    </Box>
  )
}
