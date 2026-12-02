import { schemeError, type Slip39Scheme } from '@/lib/slip39'
import { WalletError } from './errors'

// How a Shamir backup is split, as typed in the terminal: "2of3" for one
// group, or groups like "family:2of3" with how many groups are needed.

/** A scheme with each group's name, which is printed on its shares but isn't part of them. */
export type NamedScheme = { groupThreshold: number; groups: { name: string; threshold: number; count: number }[] }

const GROUP = /^(?:([^:]+):)?\s*(\d+)\s*(?:of|\/)\s*(\d+)$/i

/** Parses "2of3", "2/3" or "family:2of3". */
export function parseGroup(spec: string): NamedScheme['groups'][number] {
  const match = GROUP.exec(spec.trim())
  if (!match) throw new WalletError('INVALID_INPUT', `"${spec}" isn't a group: write it like 2of3 or family:2of3`)
  return { name: (match[1] ?? '').trim(), threshold: Number(match[2]), count: Number(match[3]) }
}

/** The scheme from one group ("2of3") or several groups and how many are needed. */
export function parseScheme(groups: string[], groupThreshold?: number): NamedScheme {
  const parsed = groups.map(parseGroup)
  const scheme = { groupThreshold: groupThreshold ?? (parsed.length === 1 ? 1 : parsed.length), groups: parsed }
  const error = schemeError(toSlip39(scheme))
  if (error) throw new WalletError('INVALID_INPUT', error)
  return scheme
}

export function toSlip39({ groupThreshold, groups }: NamedScheme): Slip39Scheme {
  return { groupThreshold, groups: groups.map(({ threshold, count }) => ({ threshold, count })) }
}

/** The web wallet's sentence for a scheme: "Any 2 of the 3 shares restore the wallet." */
export function describeScheme({ groupThreshold, groups }: NamedScheme): string {
  const total = groups.reduce((sum, group) => sum + group.count, 0)
  const shares = `${total} share${total === 1 ? '' : 's'} in all`
  if (groups.length === 1) {
    const { threshold, count } = groups[0]!
    return count === 1 ? 'One share restores the wallet.' : `Any ${threshold} of the ${count} shares restore the wallet.`
  }
  const needed = groupThreshold === groups.length ? `All ${groups.length}` : `Any ${groupThreshold} of the ${groups.length}`
  return `${needed} groups restore the wallet, each with enough of its own shares: ${shares}.`
}

/** The web wallet's presets. */
export const SCHEME_PRESETS: { label: string; scheme: NamedScheme }[] = [
  { label: '1 share', scheme: { groupThreshold: 1, groups: [{ name: '', threshold: 1, count: 1 }] } },
  { label: '2 of 3', scheme: { groupThreshold: 1, groups: [{ name: '', threshold: 2, count: 3 }] } },
  { label: '3 of 5', scheme: { groupThreshold: 1, groups: [{ name: '', threshold: 3, count: 5 }] } },
  {
    label: 'You, or 2 of 3 family',
    scheme: {
      groupThreshold: 1,
      groups: [
        { name: 'You', threshold: 1, count: 1 },
        { name: 'Family', threshold: 2, count: 3 },
      ],
    },
  },
  {
    label: '2 of 3 groups',
    scheme: {
      groupThreshold: 2,
      groups: [
        { name: 'You', threshold: 2, count: 3 },
        { name: 'Family', threshold: 2, count: 3 },
        { name: 'Friends', threshold: 1, count: 1 },
      ],
    },
  },
]
