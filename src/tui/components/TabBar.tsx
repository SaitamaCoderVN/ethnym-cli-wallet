import { Box, Text } from 'ink'

type Props = {
  items: string[]
  active: number
  /** Prefix each item with the number key that selects it. */
  numbered?: boolean
}

/** A row of tabs. The active one is drawn inverse, like the web wallet's navbar. */
export function TabBar({ items, active, numbered = false }: Props) {
  return (
    <Box gap={1}>
      {items.map((label, i) => {
        const text = ` ${numbered ? `${i + 1} ` : ''}${label} `
        return i === active ? (
          <Text key={label} inverse bold>
            {text}
          </Text>
        ) : (
          <Text key={label} dimColor>
            {text}
          </Text>
        )
      })}
    </Box>
  )
}
