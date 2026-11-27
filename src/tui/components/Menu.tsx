import { Box, Text, useInput } from 'ink'
import { useRef, useState } from 'react'

export type MenuItem<T> = { label: string; value: T }

type Props<T> = {
  items: MenuItem<T>[]
  onSelect: (value: T) => void
  initialIndex?: number
  /** Only an active menu takes keys and highlights its cursor. */
  active?: boolean
}

/** A vertical list picked with ↑/↓ (or j/k) and enter. */
export function Menu<T>({ items, onSelect, initialIndex = 0, active = true }: Props<T>) {
  const [index, setIndexState] = useState(Math.max(0, initialIndex))
  // Several keys can arrive in one read, before React re-renders. Reading the
  // ref makes enter select the row the earlier keys moved to, not a stale one.
  const indexRef = useRef(index)
  const setIndex = (next: number) => {
    indexRef.current = next
    setIndexState(next)
  }

  useInput(
    (input, key) => {
      const n = items.length
      if (key.upArrow || input === 'k') setIndex((indexRef.current - 1 + n) % n)
      else if (key.downArrow || input === 'j') setIndex((indexRef.current + 1) % n)
      else if (key.return) {
        const item = items[indexRef.current]
        if (item) onSelect(item.value)
      }
    },
    { isActive: active },
  )

  return (
    <Box flexDirection="column">
      {items.map((item, i) => (
        <Text key={item.label} color={active && i === index ? 'cyan' : undefined}>
          {i === index ? '❯ ' : '  '}
          {item.label}
        </Text>
      ))}
    </Box>
  )
}
