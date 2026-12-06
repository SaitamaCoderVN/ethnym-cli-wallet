import { WalletError } from './errors'
import { withSpinnerPaused } from './progress'

/**
 * Whether ethnym may ask the person at the keyboard. Agents read stdout through
 * a pipe and can't answer, so commands never prompt unless both ends are a
 * terminal: they fail with a coded error and a hint instead.
 */
export function canPrompt(): boolean {
  // isTTY is undefined, not false, on a pipe or a file, whatever its type says.
  return !promptsDisabled && (process.stdin.isTTY ?? false) && (process.stdout.isTTY ?? false)
}

let promptsDisabled = false

/**
 * For the interactive UI: Ink owns the terminal, so lib code must never read
 * it directly. The UI asks for passwords in its own fields instead.
 */
export function disablePrompts(): void {
  promptsDisabled = true
}

/** Reads a line without echoing it, for passwords and secrets. Prompts go to stderr. */
export async function promptSecret(label: string): Promise<string> {
  return readLine(label, { mask: true })
}

/** Reads a line with echo. */
export async function promptLine(label: string): Promise<string> {
  return readLine(label, { mask: false })
}

/** Asks a yes/no question. Anything but y or yes is no. */
export async function confirm(question: string): Promise<boolean> {
  const answer = await promptLine(`${question} [y/N] `)
  return /^y(es)?$/i.test(answer.trim())
}

function readLine(label: string, options: { mask: boolean }): Promise<string> {
  // A spinner would draw over the prompt.
  return withSpinnerPaused(() => readLineNow(label, options))
}

function readLineNow(label: string, { mask }: { mask: boolean }): Promise<string> {
  if (!canPrompt()) {
    throw new WalletError('TTY_REQUIRED', 'This needs an answer from a person at a terminal')
  }
  const stdin = process.stdin
  process.stderr.write(label)

  return new Promise((resolve, reject) => {
    // What was typed, a character (code point) each, so backspace removes one.
    const typed: string[] = []
    const wasRaw = stdin.isRaw
    stdin.setRawMode(true)
    stdin.resume()

    const done = (error?: Error) => {
      stdin.off('data', onData)
      stdin.setRawMode(wasRaw)
      stdin.pause()
      process.stderr.write('\n')
      if (error) reject(error)
      else resolve(typed.join(''))
    }

    const onData = (chunk: Buffer) => {
      // Drop escape sequences (arrow keys, bracketed-paste markers) so none of their bytes become input.
      const text = Bun.stripANSI(chunk.toString('utf8'))
      for (const char of text) {
        if (char === '\r' || char === '\n') return done()
        if (char === '\u0003') return done(new WalletError('INVALID_INPUT', 'Cancelled'))
        if (char === '\u007f' || char === '\b') {
          if (typed.length) {
            typed.pop()
            if (!mask) process.stderr.write('\b \b')
          }
          continue
        }
        // Ignore other control characters, including the start of arrow-key sequences.
        if (char < ' ') continue
        typed.push(char)
        if (!mask) process.stderr.write(char)
      }
    }
    stdin.on('data', onData)
  })
}
