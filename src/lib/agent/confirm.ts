import { WalletError } from '../errors'
import { type ConfirmPrefs, confirmPrefs } from '../settings-store'

/** How long a confirmation dialog waits for an answer. */
export const CONFIRM_TIMEOUT_SECONDS = 120

/** What happened at the desktop. */
export type ConfirmAnswer = 'sign' | 'deny' | 'timeout'

/**
 * Asks the person at the desktop to approve a signature, in a system dialog an
 * AI agent can't click. The style and the default button come from
 * `ethnym settings confirm`. Throws CONFIRM_UNAVAILABLE when no dialog can be
 * shown (no desktop session, no dialog program).
 */
export async function confirmOnDesktop(title: string, lines: string[], prefs?: ConfirmPrefs): Promise<ConfirmAnswer> {
  const text = lines.join('\n')
  const use = prefs ?? (await confirmPrefs())
  if (process.platform === 'darwin') return macDialog(macScript(title, text, use))
  if (process.platform === 'linux') return linuxDialog(title, text, use)
  throw new WalletError('CONFIRM_UNAVAILABLE', `Confirmation dialogs aren't supported on ${process.platform}`)
}

/** An AppleScript string literal. */
function appleScriptString(text: string): string {
  return `"${text.replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"`
}

/**
 * The AppleScript for the dialog. Deny is always the cancel button (esc), and
 * Sign stays on the right; the setting picks which one enter presses.
 */
export function macScript(title: string, text: string, { defaultButton, style }: ConfirmPrefs): string {
  const buttons = `buttons {"Deny", "Sign"} default button "${defaultButton === 'sign' ? 'Sign' : 'Deny'}" cancel button "Deny"`
  const wait = `giving up after ${CONFIRM_TIMEOUT_SECONDS}`
  return style === 'alert'
    ? `display alert ${appleScriptString(title)} message ${appleScriptString(text)} as critical ${buttons} ${wait}`
    : `display dialog ${appleScriptString(text)} with title ${appleScriptString(title)} ${buttons} with icon caution ${wait}`
}

async function macDialog(script: string): Promise<ConfirmAnswer> {
  const proc = Bun.spawn(['osascript', '-e', script], { stdout: 'pipe', stderr: 'pipe' })
  const [output, error, code] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited])
  if (code === 0) return output.includes('gave up:true') ? 'timeout' : output.includes('button returned:Sign') ? 'sign' : 'deny'
  // Deny is the cancel button: osascript fails with "User canceled. (-128)".
  if (error.includes('-128')) return 'deny'
  throw new WalletError('CONFIRM_UNAVAILABLE', `The confirmation dialog couldn't open: ${error.trim() || `osascript exited ${code}`}`, {
    hint: 'Is the Mac unlocked, with someone logged in at the screen?',
  })
}

async function linuxDialog(title: string, text: string, { defaultButton }: ConfirmPrefs): Promise<ConfirmAnswer> {
  const zenity = Bun.which('zenity')
  if (zenity) {
    const proc = Bun.spawn(
      [
        zenity,
        '--question',
        `--title=${title}`,
        `--text=${text}`,
        '--ok-label=Sign',
        '--cancel-label=Deny',
        ...(defaultButton === 'sign' ? [] : ['--default-cancel']),
        '--no-markup',
        `--timeout=${CONFIRM_TIMEOUT_SECONDS}`,
      ],
      { stdout: 'ignore', stderr: 'ignore' },
    )
    // zenity: 0 OK, 1 cancel, 5 timeout.
    const code = await proc.exited
    if (code === 0) return 'sign'
    if (code === 1) return 'deny'
    if (code === 5) return 'timeout'
    throw new WalletError('CONFIRM_UNAVAILABLE', `zenity couldn't show the dialog (exit ${code})`)
  }
  const kdialog = Bun.which('kdialog')
  if (kdialog) {
    const proc = Bun.spawn([kdialog, '--title', title, '--yes-label', 'Sign', '--no-label', 'Deny', '--warningyesno', text], {
      stdout: 'ignore',
      stderr: 'ignore',
    })
    const code = await proc.exited
    if (code === 0) return 'sign'
    if (code === 1) return 'deny'
    throw new WalletError('CONFIRM_UNAVAILABLE', `kdialog couldn't show the dialog (exit ${code})`)
  }
  throw new WalletError('CONFIRM_UNAVAILABLE', 'No dialog program found for confirmations', {
    hint: 'Install zenity or kdialog, or unlock without --confirm.',
  })
}
