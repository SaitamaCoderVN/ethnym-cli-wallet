import { Box, Text, useInput } from 'ink'
import { useState } from 'react'

export type MenuItem<T> = { label: string; value: T }

type Props<T> = {
  items: MenuItem<T>[]
  onSelect: (value: T) => void
  initialIndex?: number
}

/** A vertical list picked with ↑/↓ (or j/k) and enter. */
export function Menu<T>({ items, onSelect, initialIndex = 0 }: Props<T>) {
  const [index, setIndex] = useState(Math.max(0, initialIndex))

  useInput((input, key) => {
    if (key.upArrow || input === 'k') setIndex((i) => (i - 1 + items.length) % items.length)
    else if (key.downArrow || input === 'j') setIndex((i) => (i + 1) % items.length)
    else if (key.return) {
      const item = items[index]
      if (item) onSelect(item.value)
    }
  })

  return (
    <Box flexDirection="column">
      {items.map((item, i) => (
        <Text key={item.label} color={i === index ? 'cyan' : undefined}>
          {i === index ? '❯ ' : '  '}
          {item.label}
        </Text>
      ))}
    </Box>
  )
}
