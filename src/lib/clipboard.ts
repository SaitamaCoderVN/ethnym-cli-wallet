// Copies text to the system clipboard, for links people pass along: pbcopy on
// macOS, clip on Windows, and wl-copy, xclip or xsel on Linux. Best effort:
// false when none of them works (no display, nothing installed).

const COMMANDS: Record<string, string[][]> = {
  darwin: [['pbcopy']],
  win32: [['clip']],
}
const LINUX = [['wl-copy'], ['xclip', '-selection', 'clipboard'], ['xsel', '--clipboard', '--input']]

export async function copyToClipboard(text: string): Promise<boolean> {
  for (const command of COMMANDS[process.platform] ?? LINUX) {
    try {
      const proc = Bun.spawn(command, { stdin: 'pipe', stdout: 'ignore', stderr: 'ignore' })
      await proc.stdin.write(text)
      await proc.stdin.end()
      if ((await proc.exited) === 0) return true
    } catch {
      // Not installed: try the next one.
    }
  }
  return false
}
