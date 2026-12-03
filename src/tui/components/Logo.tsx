import { Box, Text } from 'ink'
import { LOGO_GAP, logoRows } from '../logo'

/** The ETHnym logo: the symbol, with the wordmark when there's room. */
export function Logo({ columns }: { columns: number }) {
  return (
    <Box flexDirection="column">
      {logoRows(columns).map(({ symbol, text, kind }, i) => (
        // biome-ignore lint/suspicious/noArrayIndexKey: fixed rows
        <Text key={i}>
          {symbol}
          {text ? LOGO_GAP : ''}
          <Text bold={kind === 'wordmark' || kind === 'name'} dimColor={kind === 'tagline'}>
            {text}
          </Text>
        </Text>
      ))}
    </Box>
  )
}
