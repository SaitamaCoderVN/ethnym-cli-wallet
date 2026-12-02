import { Box, Text } from 'ink'
import type { ReactNode } from 'react'

type Props = {
  items: { key: string; node: ReactNode }[]
  /** The cursor, or -1 for none. */
  index: number
  /** Rows shown at once; the list scrolls to keep the cursor in view. */
  height?: number
  active?: boolean
  empty?: ReactNode
}

/** A list with a cursor that scrolls. Keys are handled by the panel. */
export function ScrollList({ items, index, height = 8, active = true, empty }: Props) {
  if (items.length === 0) return <>{empty ?? <Text dimColor>Nothing here yet.</Text>}</>
  const start = Math.max(0, Math.min(index - Math.floor(height / 2), items.length - height))
  const shown = items.slice(start, start + height)
  return (
    <Box flexDirection="column">
      {start > 0 && <Text dimColor>  ↑ {start} more</Text>}
      {shown.map((item, i) => {
        const at = start + i
        return (
          <Box key={item.key}>
            <Text color={active && at === index ? 'cyan' : undefined}>{at === index ? '❯ ' : '  '}</Text>
            <Box flexDirection="column" flexGrow={1}>
              {item.node}
            </Box>
          </Box>
        )
      })}
      {start + height < items.length && <Text dimColor>  ↓ {items.length - start - height} more</Text>}
    </Box>
  )
}

/** ↑↓ / j k for a list cursor. Returns the new index, or undefined if the key isn't a move. */
export function moveCursor(input: string, key: { upArrow: boolean; downArrow: boolean }, index: number, count: number): number | undefined {
  if (count === 0) return undefined
  if (key.upArrow || input === 'k') return Math.max(0, index - 1)
  if (key.downArrow || input === 'j') return Math.min(count - 1, index + 1)
  return undefined
}
