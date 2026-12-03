// ETHnym's logo in one line: the symbol (three bars in a white square) as
// "≡ " in reverse video, so it follows the terminal's colors, then the name.

export const MARK = '≡ '
export const NAME = 'ETHnym'

/** The logo for a plain terminal (the menus' title line). */
export function logoLine(color: boolean): string {
  return color ? `\u001B[7m${MARK}\u001B[27m \u001B[1m${NAME}\u001B[22m` : `${MARK.trim()} ${NAME}`
}
