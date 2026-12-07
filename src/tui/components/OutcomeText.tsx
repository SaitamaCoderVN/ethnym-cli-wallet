import { Box, Text } from 'ink'
import { type Outcome, outcome } from '../../lib/explain'

/** What to do while a transaction sent from the app waits to be mined. */
export const WHILE_WAITING = 'the Activity page (3) shows when it is, and s there speeds it up, c cancels it.'

/** A transaction's result in sentences: what it did, then what became of it (yellow when it failed or another took its place). */
export function OutcomeText({ did, result, replacing = false }: { did: string; result: Outcome; replacing?: boolean }) {
  const warn = result.replacedBy !== null || result.status === 'reverted'
  return (
    <Box flexDirection="column">
      <Text color={warn ? 'yellow' : 'green'}>{did}</Text>
      <Text>{outcome(result, WHILE_WAITING, { replacing })}</Text>
    </Box>
  )
}
