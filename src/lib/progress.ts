import { AsyncLocalStorage } from 'node:async_hooks'

// Progress messages: lib code says what it's doing ("Estimating gas…") with
// report(), and whoever started the operation decides how to show it, with
// withProgress(): a spinner on stderr for the CLI, a loader in the UI, nothing
// for agents. The reporter travels with the async call, so lib functions don't
// pass it around, and concurrent operations each report to their own.

export type Reporter = (message: string) => void

const current = new AsyncLocalStorage<Reporter>()

/** Runs `fn`, sending its progress messages to `reporter`. */
export function withProgress<T>(reporter: Reporter, fn: () => T): T {
  return current.run(reporter, fn)
}

/** Says what the current operation is doing now. Messages end with "…" while in progress. */
export function report(message: string): void {
  current.getStore()?.(message)
}

/**
 * Reports a step that blocks the event loop for a while (key derivation runs
 * synchronously), after giving the screen a moment to show the message first.
 */
export async function reportBeforeBlocking(message: string): Promise<void> {
  const reporter = current.getStore()
  if (!reporter) return
  reporter(message)
  await new Promise((resolve) => setTimeout(resolve, 30))
}

/** The host of a URL, for messages: "rpc.zxstim.com". */
export function hostOf(url: string): string {
  try {
    return new URL(url).host
  } catch {
    return url
  }
}

// ── A spinner on stderr, for people running commands in a terminal ──────────

const FRAMES = ['⠋', '⠙', '⠹', '⠸', '⠼', '⠴', '⠦', '⠧', '⠇', '⠏']

export type Spinner = {
  update: (message: string) => void
  /** Hides it while something else writes to the terminal (a prompt). */
  pause: () => void
  resume: () => void
  stop: () => void
}

let active: Spinner | undefined

/** A spinner with a message on stderr. Draws nothing when stderr isn't a terminal. */
export function createSpinner(initial: string, stream: NodeJS.WriteStream = process.stderr): Spinner {
  let message = initial
  let frame = 0
  let paused = false
  let timer: ReturnType<typeof setInterval> | undefined
  const enabled = Boolean(stream.isTTY)
  const columns = () => Math.max(20, (stream.columns || 80) - 1)
  const draw = () => {
    if (!enabled || paused) return
    // Cut to the terminal's width: a wrapped line can't be overwritten with \r.
    const line = `${FRAMES[frame % FRAMES.length]} ${message}`.slice(0, columns())
    stream.write(`\r\u001B[2K\u001B[36m${line.slice(0, 1)}\u001B[0m${line.slice(1)}`)
    frame++
  }
  const clear = () => enabled && stream.write('\r\u001B[2K')
  const spinner: Spinner = {
    update(next) {
      message = next
      draw()
    },
    pause() {
      paused = true
      clear()
    },
    resume() {
      paused = false
      draw()
    },
    stop() {
      if (timer) clearInterval(timer)
      timer = undefined
      clear()
      if (active === spinner) active = undefined
    },
  }
  if (enabled) {
    timer = setInterval(draw, 80)
    // Don't keep the process alive just to animate.
    timer.unref?.()
    draw()
  }
  active = spinner
  return spinner
}

/** Pauses the active spinner around `fn`, so a prompt isn't drawn over. */
export async function withSpinnerPaused<T>(fn: () => Promise<T>): Promise<T> {
  const spinner = active
  spinner?.pause()
  try {
    return await fn()
  } finally {
    spinner?.resume()
  }
}
