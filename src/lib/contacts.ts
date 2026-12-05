import { getAddress, isAddress } from 'viem'
import type { Contact } from '@/types/contact'
import { addLog } from './logs'
import { WalletError } from './errors'
import { resolveTarget } from './network'
import { readDoc, readStore, transact, writeDoc } from './store'

// The address book: the web wallet's "address-book" list, a document in the database.
// Unlike the web form, an ENS name is resolved when the contact is added, so a
// contact always holds an address, and duplicates are caught by address.

export async function loadContacts(): Promise<Contact[]> {
  return readStore<Contact[]>('address-book', [])
}

const same = (a: string, b: string) => a.toLowerCase() === b.toLowerCase()

export type NewContact = {
  name: string
  /** A 0x address or an ENS name, resolved now. */
  address: string
  /** EVM chain id, or null for any chain. */
  chain?: number | null
  tags?: string[]
  note?: string
}

export async function addContact(input: NewContact): Promise<Contact> {
  const name = input.name.trim()
  if (!name) throw new WalletError('INVALID_INPUT', 'A contact needs a name')
  const { address, ensName } = await resolveTarget(input.address)
  const note = [input.note?.trim(), ensName && !input.note?.includes(ensName) ? `ENS: ${ensName}` : undefined].filter(Boolean).join(' · ')
  const contact: Contact = {
    id: crypto.randomUUID(),
    address,
    name,
    chain: input.chain ?? null,
    metadata: { tags: (input.tags ?? []).map((t) => t.trim()).filter(Boolean), version: '0.0.1', note },
  }
  transact(() => {
    const contacts = readDoc<Contact[]>('address-book', [])
    const existing = contacts.find((c) => same(c.address, address))
    if (existing) throw new WalletError('DUPLICATE', `${address} is already in the address book as ${existing.name}`)
    writeDoc('address-book', [...contacts, contact])
  })
  await addLog({ action: 'contact.add', text: `Added ${name} to the address book: ${address}${ensName ? ` (${ensName})` : ''}` })
  return contact
}

/** A contact by id, address or name (any case). */
export async function findContact(query: string): Promise<Contact> {
  const contacts = await loadContacts()
  const q = query.trim()
  const matches = contacts.filter((c) => c.id === q || same(c.address, q) || same(c.name, q))
  if (matches.length === 1) return matches[0]!
  if (matches.length > 1) {
    throw new WalletError('AMBIGUOUS_WALLET', `${matches.length} contacts match "${query}"`, { hint: 'Use the address instead.' })
  }
  throw new WalletError('NOT_FOUND', `No contact matches "${query}"`, { hint: 'Run `ethnym contacts list`.' })
}

export async function removeContact(query: string): Promise<Contact> {
  const contact = await findContact(query)
  transact(() => writeDoc('address-book', readDoc<Contact[]>('address-book', []).filter((c) => c.id !== contact.id)))
  await addLog({ action: 'contact.remove', text: `Removed ${contact.name} from the address book: ${contact.address}` })
  return contact
}

/** The web wallet's search: name, address, tags or note, ignoring case. */
export async function searchContacts(query = ''): Promise<Contact[]> {
  const q = query.trim().toLowerCase()
  const contacts = await loadContacts()
  if (!q) return contacts
  return contacts.filter(
    (c) =>
      c.name.toLowerCase().includes(q) ||
      c.address.toLowerCase().includes(q) ||
      c.metadata.tags.some((t) => t.toLowerCase().includes(q)) ||
      c.metadata.note.toLowerCase().includes(q),
  )
}

/** A contact's address by exact name, for using names where an address goes. */
export async function contactAddress(name: string): Promise<{ address: string; label: string } | undefined> {
  const matches = (await loadContacts()).filter((c) => same(c.name, name.trim()) && isAddress(c.address, { strict: false }))
  return matches.length === 1 ? { address: getAddress(matches[0]!.address), label: matches[0]!.name } : undefined
}
