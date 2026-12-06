import { type Hex, keccak256 } from 'viem'
import { readDoc, transact, writeDoc, ethnymHome } from './store'

/**
 * What zxstim-rpc says about what's left, read from the headers of the answers
 * ethnym gets anyway, so nothing is counted here and no request is made to find
 * out. The RPC transport (network.ts) hands each response to `noteResponse`.
 *
 * - The free allowance (keyless route): X-Free-Remaining and X-Free-Limit, the
 *   exact calls left today. It belongs to the IP (an IPv6 /64), not to this
 *   device: every app, device and person behind it shares it. It resets at
 *   00:00 UTC, and every chain shares it.
 * - Credits (paid route, rpc-account.ts): X-Credits-Remaining, the account's
 *   balance after the request, by the hash of the API key it was spent with.
 *
 * Fast on purpose: noting an answer reads a few headers into memory. It's saved
 * (the 'rpc-usage' document) once, when the process exits, or 5 s after an
 * answer in the app and the MCP server. Not in backups: it's out of date by the
 * next answer.
 */

export type FreeAllowance = {
  /** The RPC's host, e.g. rpc.zxstim.com. */
  host: string
  /** Calls left today. The full allowance when nothing was seen since 00:00 UTC. */
  remaining: number
  /** Calls per UTC day. */
  limit: number
  /** When the count was true: the last answer seen, or 00:00 UTC if that was before. */
  asOf: string
  /** The next 00:00 UTC. */
  resetsAt: string
  /** Why the RPC is refusing requests (the server's words), while that lasts; otherwise null. */
  refused: string | null
}

/** An account's credits, as the last answer that said gave them. 1 credit = 1 JSON-RPC call. */
export type CreditsSeen = { remaining: number; asOf: string }

type Seen = { remaining: number; limit: number; seenAt: number; refused?: string; refusedUntil?: number }
type Credits = { remaining: number; seenAt: number }
type Doc = { free?: Record<string, Seen>; credits?: Record<string, Credits> }

const DAY = 24 * 60 * 60_000
const SAVE_AFTER_MS = 5_000
/** A refusal waits longer than this only for the day's allowance; the per-minute one is shorter. */
const MINUTE_SEC = 60

/** Answers seen and not saved yet, for the home they belong to. */
let unsaved: { home: string; free: Map<string, Seen>; credits: Map<string, Credits> } | undefined
let saveTimer: ReturnType<typeof setTimeout> | undefined
let exitHook = false

function hostOf(url: string): string {
  try {
    return new URL(url).host
  } catch {
    return url
  }
}

function count(value: string | null): number | undefined {
  if (value === null || !/^\d+$/.test(value.trim())) return undefined
  return Number(value)
}

/** The API key in a paid RPC URL (…/rpc/{chain}/{key}), if it is one. */
export function apiKeyIn(url: string): Hex | undefined {
  return /\/rpc\/[^/]+\/(0x[0-9a-fA-F]{64})\/?$/.exec(url)?.[1]?.toLowerCase() as Hex | undefined
}

/** How credits are filed: by the API key's hash, never the key. */
export function keyHashOf(apiKey: Hex): Hex {
  return keccak256(apiKey)
}

/**
 * Notes an RPC answer: the free allowance or the credits it carries. A free
 * refusal (429) also notes the server's message, and a paid one out of credits
 * (402) notes none left. Returns the response to hand on, which is the same one
 * except for a refusal that would make viem wait for hours: viem honours
 * Retry-After, and the daily allowance's is until midnight.
 */
export async function noteResponse(url: string, response: Response, now = Date.now()): Promise<Response> {
  const apiKey = apiKeyIn(url)
  if (apiKey) {
    const credits = count(response.headers.get('x-credits-remaining')) ?? (response.status === 402 ? 0 : undefined)
    if (credits !== undefined) rememberCredits(keyHashOf(apiKey), credits, now)
    return response
  }

  const remaining = count(response.headers.get('x-free-remaining'))
  const limit = count(response.headers.get('x-free-limit'))
  if (remaining === undefined || limit === undefined) return response

  const seen: Seen = { remaining, limit, seenAt: now }
  let handOn = response
  if (response.status === 429) {
    // A refusal is a few bytes; read from a copy, so viem still gets the body.
    const text = await response.clone().text()
    const retryAfter = count(response.headers.get('retry-after')) ?? 0
    seen.refused = refusalMessage(text)
    seen.refusedUntil = now + retryAfter * 1000
    if (retryAfter > MINUTE_SEC) {
      // viem then retries a few times within a second, and gives up.
      const headers = new Headers(response.headers)
      headers.delete('retry-after')
      handOn = new Response(text, { status: response.status, statusText: response.statusText, headers })
    }
  }
  pending().free.set(hostOf(url), seen)
  return handOn
}

/** The JSON-RPC error message in a refusal's body. */
function refusalMessage(text: string): string | undefined {
  try {
    const message = (JSON.parse(text) as { error?: { message?: unknown } }).error?.message
    return typeof message === 'string' ? message : undefined
  } catch {
    return undefined
  }
}

/** Remembers an account's credits, from a paid answer or a balance read (rpc-account.ts). */
export function rememberCredits(keyHash: Hex, remaining: number, now = Date.now()): void {
  pending().credits.set(keyHash.toLowerCase(), { remaining, seenAt: now })
}

/** What's waiting to be saved for this home, with the save scheduled. */
function pending() {
  const home = ethnymHome()
  if (unsaved?.home !== home) unsaved = { home, free: new Map(), credits: new Map() }
  if (!exitHook) {
    exitHook = true
    process.on('exit', () => saveRpcUsage())
  }
  if (!saveTimer) {
    saveTimer = setTimeout(() => saveRpcUsage(), SAVE_AFTER_MS)
    saveTimer.unref?.()
  }
  return unsaved
}

/** Adds what's in `from` to `into`, keeping the newer of two for one key. */
function merge<T extends { seenAt: number }>(into: Record<string, T>, from: Iterable<[string, T]>): Record<string, T> {
  for (const [key, seen] of from) if (!into[key] || into[key].seenAt < seen.seenAt) into[key] = seen
  return into
}

/**
 * Saves the answers seen, keeping the newest for each when another ethnym saved
 * one at the same time. Only into the home they were seen for (tests switch
 * homes). Never throws: a count that can't be saved isn't worth failing a
 * command over.
 */
export function saveRpcUsage(now = Date.now()): void {
  if (saveTimer) clearTimeout(saveTimer)
  saveTimer = undefined
  const waiting = unsaved
  unsaved = undefined
  if (!waiting || (!waiting.free.size && !waiting.credits.size) || waiting.home !== ethnymHome()) return
  try {
    transact(() => {
      const doc = readDoc<Doc>('rpc-usage', {})
      const free = merge(doc.free ?? {}, waiting.free)
      const credits = merge(doc.credits ?? {}, waiting.credits)
      // Older than yesterday says nothing any more.
      for (const list of [free, credits] as Record<string, { seenAt: number }>[]) {
        for (const key of Object.keys(list)) if (now - list[key]!.seenAt > 2 * DAY) delete list[key]
      }
      writeDoc('rpc-usage', { free, credits } satisfies Doc)
    })
  } catch {}
}

/** The saved answers with the unsaved ones on top. */
function current(): Required<Doc> {
  let doc: Doc = {}
  try {
    doc = readDoc<Doc>('rpc-usage', {})
  } catch {}
  const mine = unsaved?.home === ethnymHome() ? unsaved : undefined
  return { free: merge(doc.free ?? {}, mine?.free ?? []), credits: merge(doc.credits ?? {}, mine?.credits ?? []) }
}

const utcDay = (ms: number) => Math.floor(ms / DAY)

function present(host: string, seen: Seen, now: number): FreeAllowance {
  const midnight = utcDay(now) * DAY
  const today = seen.seenAt >= midnight
  return {
    host,
    remaining: today ? seen.remaining : seen.limit,
    limit: seen.limit,
    asOf: new Date(today ? seen.seenAt : midnight).toISOString(),
    resetsAt: new Date(midnight + DAY).toISOString(),
    refused: today && seen.refused && (seen.refusedUntil ?? 0) > now ? seen.refused : null,
  }
}

/** The free allowance of each RPC that has said so, most recently seen first. Makes no request. */
export function freeAllowances(now = Date.now()): FreeAllowance[] {
  return Object.entries(current().free)
    .toSorted(([, a], [, b]) => b.seenAt - a.seenAt)
    .map(([host, seen]) => present(host, seen, now))
}

/** The free allowance of the RPC at `url`, if it has said. */
export function freeAllowanceFor(url: string, now = Date.now()): FreeAllowance | undefined {
  const host = hostOf(url)
  return freeAllowances(now).find((a) => a.host === host)
}

/** The credits last seen for an API key's account, if any. Makes no request. */
export function creditsSeen(keyHash: Hex): CreditsSeen | undefined {
  const seen = current().credits[keyHash.toLowerCase()]
  return seen && { remaining: seen.remaining, asOf: new Date(seen.seenAt).toISOString() }
}

export function ago(ms: number): string {
  const min = Math.round(ms / 60_000)
  if (min < 1) return 'just now'
  if (min < 60) return `${min} min ago`
  const h = Math.floor(min / 60)
  return `${h} h ${min % 60} min ago`
}

function untilText(ms: number): string {
  const min = Math.max(1, Math.round(ms / 60_000))
  return min < 60 ? `${min} min` : `${Math.floor(min / 60)} h ${min % 60} min`
}

/** "8,766 of 10,000 free calls left today (as of 2 min ago). Resets at 00:00 UTC, in 9 h 12 min." */
export function describeFreeAllowance(a: FreeAllowance, now = Date.now()): string {
  const left = `${a.remaining.toLocaleString('en-US')} of ${a.limit.toLocaleString('en-US')} free calls left today`
  const asOf = Date.parse(a.asOf)
  const when = asOf === utcDay(now) * DAY ? 'it reset at 00:00 UTC' : `as of ${ago(now - asOf)}`
  const reset = `Resets at 00:00 UTC, in ${untilText(Date.parse(a.resetsAt) - now)}.`
  return `${a.refused ? `Refusing requests: ${a.refused}. ` : ''}${left} (${when}). ${reset}`
}

/** "12,345 credits left (as of 2 min ago)": 1 credit is one call. */
export function describeCredits(credits: CreditsSeen, now = Date.now()): string {
  return `${credits.remaining.toLocaleString('en-US')} credits left (as of ${ago(now - Date.parse(credits.asOf))})`
}

/** For tests: forgets answers not saved yet. */
export function resetRpcUsageMemory(): void {
  if (saveTimer) clearTimeout(saveTimer)
  saveTimer = undefined
  unsaved = undefined
}
