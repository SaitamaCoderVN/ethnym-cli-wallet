import { WalletError } from '../errors'

/** How long a confirmation dialog waits before counting as "Deny". */
export const CONFIRM_TIMEOUT_SECONDS = 120

/**
 * Asks the person at the desktop to approve a signature, in a system dialog an
 * AI agent can't click. Resolves true for "Sign"; false for "Deny", closing
 * the dialog, or the timeout. Throws when there's no dialog to show.
 */
export async function confirmOnDesktop(title: string, lines: string[]): Promise<boolean> {
  const text = lines.join('\n')
  if (process.platform === 'darwin') return macDialog(title, text)
  if (process.platform === 'linux') return linuxDialog(title, text)
  throw new WalletError('CONFIRM_UNAVAILABLE', `Confirmation dialogs aren't supported on ${process.platform}`)
}

/** An AppleScript string literal. */
function appleScriptString(text: string): string {
  return `"${text.replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"`
}

async function macDialog(title: string, text: string): Promise<boolean> {
  const script = [
    `display dialog ${appleScriptString(text)}`,
    `with title ${appleScriptString(title)}`,
    'buttons {"Deny", "Sign"} default button "Deny" cancel button "Deny"',
    `with icon caution giving up after ${CONFIRM_TIMEOUT_SECONDS}`,
  ].join(' ')
  const proc = Bun.spawn(['osascript', '-e', script], { stdout: 'pipe', stderr: 'ignore' })
  const output = await new Response(proc.stdout).text()
  // "Deny" is the cancel button: osascript exits 1. A timeout says "gave up:true".
  return (await proc.exited) === 0 && output.includes('button returned:Sign') && !output.includes('gave up:true')
}

async function linuxDialog(title: string, text: string): Promise<boolean> {
  const zenity = Bun.which('zenity')
  if (zenity) {
    const proc = Bun.spawn(
      [zenity, '--question', `--title=${title}`, `--text=${text}`, '--ok-label=Sign', '--cancel-label=Deny', '--no-markup', `--timeout=${CONFIRM_TIMEOUT_SECONDS}`],
      { stdout: 'ignore', stderr: 'ignore' },
    )
    return (await proc.exited) === 0
  }
  const kdialog = Bun.which('kdialog')
  if (kdialog) {
    const proc = Bun.spawn([kdialog, '--title', title, '--yes-label', 'Sign', '--no-label', 'Deny', '--warningyesno', text], {
      stdout: 'ignore',
      stderr: 'ignore',
    })
    return (await proc.exited) === 0
  }
  throw new WalletError('CONFIRM_UNAVAILABLE', 'No dialog program found for confirmations', {
    hint: 'Install zenity or kdialog, or unlock without --confirm.',
  })
}
