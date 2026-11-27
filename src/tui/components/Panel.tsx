import { Box, Text } from 'ink'
import type { ReactNode } from 'react'

type Props = {
  title: string
  /** The panel that gets the keys. Drawn in cyan. */
  active: boolean
  /** Hidden panels stay mounted, so their state survives switching away. */
  hidden?: boolean
  children: ReactNode
}

export function Panel({ title, active, hidden = false, children }: Props) {
  return (
    <Box
      display={hidden ? 'none' : 'flex'}
      flexDirection="column"
      flexGrow={1}
      flexBasis={0}
      gap={1}
      paddingX={1}
      borderStyle="round"
      borderColor={active ? 'cyan' : 'gray'}
    >
      <Text bold color={active ? 'cyan' : undefined}>
        {title}
      </Text>
      {children}
    </Box>
  )
}
