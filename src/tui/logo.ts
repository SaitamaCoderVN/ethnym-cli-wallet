import pkg from '../../package.json' with { type: 'json' }

// The ETHnym logo in block characters: the symbol (a white square with three
// bars, inside the black square that the terminal's background provides) and
// the wordmark. Foreground only, so it reads with or without color; on a light
// theme it comes out inverted. The app shows it at launch, the menus above
// their first question.

export const SYMBOL = [
  '████████████',
  '████████████',
  '████████████',
  '█▄▄▄▄▄██████',
  '█▄▄▄▄▄██████',
  '█▄▄▄▄▄██████',
]

export const WORDMARK = [
  '███████ ████████ ██   ██',
  '██         ██    ██   ██',
  '█████      ██    ███████ ██▀▀██ ██  ██ ██▀██▀██',
  '██         ██    ██   ██ ██  ██ ██  ██ ██ ██ ██',
  '███████    ██    ██   ██ ██  ██ ▀█████ ██ ██ ██',
  '                                ▄▄▄▄██',
]

export const TAGLINE = `wallet for the terminal · v${pkg.version}`

const GAP = '   '

export type LogoRow = { symbol: string; text: string; kind: 'wordmark' | 'name' | 'tagline' | 'none' }

/**
 * The logo for a terminal `columns` wide: the symbol with the wordmark and the
 * tagline, or, when that doesn't fit, the symbol with the name.
 */
export function logoRows(columns: number): LogoRow[] {
  const indent = ' '.repeat(SYMBOL[0]!.length)
  const wide = SYMBOL[0]!.length + GAP.length + Math.max(...WORDMARK.map((line) => line.length))
  if (columns >= wide) {
    return [
      ...SYMBOL.map((symbol, i) => ({ symbol, text: WORDMARK[i]!, kind: 'wordmark' as const })),
      { symbol: indent, text: TAGLINE, kind: 'tagline' },
    ]
  }
  return SYMBOL.map((symbol, i) => ({
    symbol,
    text: i === 2 ? 'ETHnym' : i === 3 ? TAGLINE : '',
    kind: i === 2 ? ('name' as const) : i === 3 ? ('tagline' as const) : ('none' as const),
  }))
}

/** The logo as text for a plain terminal, bold and dim when colors are on. */
export function logoText(columns: number, color: boolean): string {
  const style = (kind: LogoRow['kind'], text: string) =>
    !color || !text ? text : kind === 'tagline' ? `\u001B[2m${text}\u001B[22m` : `\u001B[1m${text}\u001B[22m`
  return logoRows(columns)
    .map(({ symbol, text, kind }) => (text ? `${symbol}${GAP}${style(kind, text)}` : symbol).trimEnd())
    .join('\n')
}

export { GAP as LOGO_GAP }
