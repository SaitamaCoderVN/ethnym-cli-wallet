import { WalletError } from './errors'
import { canPrompt, promptLine, promptSecret } from './prompt'

// Secrets (phrases, keys, dice rolls) never come in as arguments, where they'd
// be saved in shell history and visible in `ps`. They're typed at a prompt or
// piped on stdin, except under MCP, where stdin carries the protocol itself.

let stdinIsProtocol = false

/** Whether this process is serving MCP over stdio. */
export function isServingMcp(): boolean {
  return stdinIsProtocol
}

/** Called before serving MCP over stdio: stdin then belongs to the protocol. */
export function reserveStdinForProtocol(): void {
  stdinIsProtocol = true
}

/**
 * Whether a command may read input from stdin. Only on request (--stdin): an
 * agent's stdin may be a pipe that's open but never written to, and reading it
 * unasked would hang.
 */
export function canReadStdin(requested: boolean): boolean {
  return requested && !stdinIsProtocol
}

type ReadOptions = {
  /** The command's --stdin option. */
  stdin?: boolean | undefined
  /** Prompt label at a terminal. */
  label: string
  /** Hide what's typed. */
  mask?: boolean
  /** Shown when there is no way to get the input. */
  hint: string
}

/** Text from stdin with --stdin, otherwise from a prompt at a terminal. */
export async function readInput({ stdin = false, label, mask = true, hint }: ReadOptions): Promise<string> {
  if (canReadStdin(stdin)) {
    const text = (await Bun.stdin.text()).trim()
    if (!text) throw new WalletError('INVALID_INPUT', 'Nothing was read from stdin')
    return text
  }
  if (canPrompt()) return (mask ? await promptSecret(label) : await promptLine(label)).trim()
  throw new WalletError('TTY_REQUIRED', stdinIsProtocol ? "Secrets can't be passed through MCP" : 'There is no terminal to type this in', {
    hint,
  })
}
