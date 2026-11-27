import { Box, Text } from 'ink'

/** Body of a panel whose wallet logic doesn't exist in lib/ yet. */
export function Placeholder({ about }: { about?: string }) {
  return (
    <Box flexDirection="column">
      {about && <Text>{about}</Text>}
      <Text dimColor>Not built yet.</Text>
    </Box>
  )
}
