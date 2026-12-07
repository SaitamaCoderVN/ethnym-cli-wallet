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

/** What to do while a transaction the CLI sent waits to be mined. */
export const WHILE_WAITING = '`ethnym transactions` shows when it is, and `ethnym speed-up` pays more to hurry it.'
