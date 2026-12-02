import { create as createQrCode } from 'cuer/QrCode'

/**
 * A QR code as rows of text, two modules per character with half blocks:
 * "▀" is a dark top module, "▄" a dark bottom one. Draw it dark on light (black
 * text on a white background): scanners need the quiet zone and the polarity.
 */
export function qrRows(text: string): string[] {
  const { grid } = createQrCode(text, { errorCorrection: 'medium' })
  const quiet = 2
  const size = grid.length + quiet * 2
  const dark = (x: number, y: number) => grid[y - quiet]?.[x - quiet] === true
  const rows: string[] = []
  for (let y = 0; y < size; y += 2) {
    let row = ''
    for (let x = 0; x < size; x++) {
      const top = dark(x, y)
      const bottom = dark(x, y + 1)
      row += top && bottom ? '█' : top ? '▀' : bottom ? '▄' : ' '
    }
    rows.push(row)
  }
  return rows
}

/** The QR code for a terminal: black on white, whatever the terminal's colors. */
export function qrForTerminal(text: string): string {
  return qrRows(text)
    .map((row) => `\u001B[30;107m${row}\u001B[0m`)
    .join('\n')
}
