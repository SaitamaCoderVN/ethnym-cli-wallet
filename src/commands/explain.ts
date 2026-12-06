// What commands say to people. At a terminal, a command answers in sentences:
// what happened, what it means, and what to do next. Raw fields there made
// people run a command again to be sure it had worked. Agents, MCP clients,
// --json and --format get the fields alone: incur's `agent` is false only for
// a person at a terminal who asked for no format.

/** A command to try next, as typed after `ethnym`, and what it does. */
export type Next = { command: string; description: string }

/** Sentences for a person, and the commands to try next under a title ("Next:" by default). */
export type Explanation = string | { text: string; next?: Next[] | undefined; title?: string | undefined }

/** A command's fields, and what it tells a person instead (made by `said`). */
export type Said<D> = { data: D; explanation: Explanation }

/** The fields an agent gets, and the sentences a person at a terminal reads instead. */
export const said = <D>(data: D, explanation: Explanation): Said<D> => ({ data, explanation })

type Cta = { description: string; commands: Next[] }
type Context<D> = { agent: boolean; ok: (data: D, meta?: { cta?: Cta }) => never }
type AnyContext = { agent: boolean; ok(data: unknown, meta?: { cta?: Cta }): never }

const explainedRuns = new WeakSet<object>()

/**
 * A command's run that explains its result to a person at a terminal: it
 * returns `said(fields, sentences)`, and a person reads the sentences, with
 * the commands to try next, where agents get the fields. Every command's run
 * goes through it (test/explain.test.ts checks).
 */
export function explained<C extends Context<D>, D>(run: (c: C) => Said<D> | Promise<Said<D>>): (c: C) => Promise<D>
export function explained(run: (c: AnyContext) => Said<unknown> | Promise<Said<unknown>>) {
  const wrapped = async (c: AnyContext) => {
    const { data, explanation } = await run(c)
    if (c.agent) return data
    const { text, next = [], title = 'Next:' } = typeof explanation === 'string' ? { text: explanation } : explanation
    // incur prints a string as it is, and the commands below it.
    return next.length ? c.ok(text, { cta: { description: title, commands: next } }) : text
  }
  explainedRuns.add(wrapped)
  return wrapped
}

/** Whether a command's run explains itself (made by `explained`). */
export const isExplained = (run: unknown): boolean => typeof run === 'function' && explainedRuns.has(run)

/** A wallet's label, or any value, as one shell word: quoted when it has to be. */
export function shellWord(value: string): string {
  return /^[\w.:@/+-]+$/.test(value) ? value : `'${value.replaceAll("'", `'\\''`)}'`
}

/** "3 wallets", "1 wallet". */
export function count(n: number, one: string, many = `${one}s`): string {
  return `${n} ${n === 1 ? one : many}`
}

/** "a, b and c". */
export function andList(items: readonly string[]): string {
  return items.length <= 1 ? (items[0] ?? '') : `${items.slice(0, -1).join(', ')} and ${items.at(-1)}`
}

const timeOfDay = new Intl.DateTimeFormat(undefined, { hour: '2-digit', minute: '2-digit' })
const dayAndTime = new Intl.DateTimeFormat(undefined, { weekday: 'short', day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' })

/** A time on this computer's clock: "14:05" today, "Tue 8 Dec, 14:05" on another day. */
export function clockTime(time: number | string | Date, now = Date.now()): string {
  const date = new Date(time)
  return date.toDateString() === new Date(now).toDateString() ? timeOfDay.format(date) : dayAndTime.format(date)
}

/** "in 59 minutes", "in 2 hours", "3 days ago", "just now". */
export function fromNow(time: number | string | Date, now = Date.now()): string {
  const seconds = Math.round((new Date(time).getTime() - now) / 1000)
  const abs = Math.abs(seconds)
  if (abs < 5) return 'just now'
  const [n, unit] =
    abs < 90 ? [abs, 'second'] : abs < 90 * 60 ? [Math.round(abs / 60), 'minute'] : abs < 36 * 3600 ? [Math.round(abs / 3600), 'hour'] : [Math.round(abs / 86400), 'day']
  const span = count(n, unit)
  return seconds >= 0 ? `in ${span}` : `${span} ago`
}

/** Lines of columns, padded to line up: for lists a person reads. */
export function columns(rows: readonly (readonly string[])[], indent = '  '): string {
  const widths = rows.reduce<number[]>((w, row) => row.map((cell, i) => Math.max(w[i] ?? 0, cell.length)), [])
  return rows.map((row) => `${indent}${row.map((cell, i) => (i === row.length - 1 ? cell : cell.padEnd(widths[i] ?? 0))).join('  ')}`.trimEnd()).join('\n')
}

/** The link to a transaction on the chain's explorer, as a sentence, or nothing without one. */
export function explorerLine(url: string | null | undefined): string {
  return url ? `\nOn the explorer: ${url}` : ''
}

/** An address with the name it goes by, when it has one: "Main (0x…)". Always the full address. */
export function named(address: string, name?: string | null): string {
  return name ? `${name} (${address})` : address
}

/** A sent transaction, as far as a person needs to know: broadcast is false for one signed offline. */
export type Outcome = {
  hash: string
  status: 'success' | 'reverted' | null
  replacedBy: string | null
  explorerUrl: string | null
  broadcast?: boolean
  signedTransaction?: string
}

/** What became of a transaction, for a person: mined, failed, waiting, replaced, or signed offline. */
export function outcome(r: Outcome, { replacing = false }: { replacing?: boolean } = {}): string {
  if (r.broadcast === false) {
    return `It is signed but not sent (offline mode). To send it, run this where there is a network:\n  ethnym broadcast ${r.signedTransaction ?? r.hash}`
  }
  const state = r.replacedBy
    ? `It wasn't mined: ${r.replacedBy}, sent with the same nonce, was mined instead.`
    : r.status === 'success'
      ? 'It was mined, and succeeded.'
      : r.status === 'reverted'
        ? 'It was mined but failed (reverted): it changed nothing, and the network fee was paid anyway.'
        : replacing
          ? 'It is waiting to be mined. Only one of it and the transaction it replaces can be.'
          : 'It is waiting to be mined: `ethnym transactions` shows when it is, and `ethnym speed-up` pays more to hurry it.'
  return `${state}\nTransaction: ${r.hash}${explorerLine(r.explorerUrl)}`
}

/** "The ethnym agent signed it", when it did: why no password was asked. */
export const agentSigned = (signedWith: 'agent' | 'password', label: string) => (signedWith === 'agent' ? ` The ethnym agent signed it, as ${label} is unlocked.` : '')
