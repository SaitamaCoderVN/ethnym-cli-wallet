import { EventEmitter } from 'node:events'
import { type Key, useInput, usePaste, useStdin } from 'ink'
import { useLayoutEffect, useRef } from 'react'
import { useAppState } from './state'

/** A key handler. It may be async: see useKeys. */
export type KeyHandler = (input: string, key: Key) => void | Promise<unknown>

/**
 * Ink's useInput, for this app: use it instead.
 *
 * - Ink doesn't wait for an async handler, so its failure would go uncaught
 *   and end the app; here it shows on the app's problem line (catch it
 *   yourself to show it in the panel instead).
 * - isActive is read when a key comes, as of the screen drawn last. Ink
 *   attaches and detaches its listener in an effect, which React can leave to
 *   a later task than the one that drew the screen (after async work, when the
 *   render was slow). A key pressed in between was lost by a panel just turned
 *   on (a result's "any key to go back") or reached one just turned off.
 * - Keys that come in one read reach handlers one at a time (see routeKeys),
 *   and a paste never comes as keys: bracketed paste stays on while anything
 *   takes keys, and a paste goes to usePaste or nowhere. Without it, an Enter
 *   pasted on a review screen would sign.
 */
export function useKeys(handler: KeyHandler, options?: { isActive?: boolean }): void {
  const { fail } = useAppState()
  const events = inputEvents(useStdin())
  const active = useRef(options?.isActive !== false)
  useLayoutEffect(() => {
    active.current = options?.isActive !== false
  })
  useLayoutEffect(() => {
    if (events) routeKeys(events)
  }, [events])
  usePaste(ignorePaste)
  useInput((input, key) => {
    if (!active.current || (events && routers.get(events)?.holding)) return
    const result = handler(input, key)
    if (result instanceof Promise) result.catch(fail)
  })
}

const ignorePaste = () => {}

/**
 * The keys in one read from the terminal. Ink splits escape sequences,
 * Backspace and Ctrl+C out of a read itself, but leaves Enter, Tab and other
 * control keys inside the text around them, because a paste can hold them.
 * Pastes come apart here (see useKeys), so a read is typing: control keys go
 * one by one and printable text stays together, the way a text field takes it.
 */
export function splitKeys(data: string): string[] {
  if (data.startsWith('\u001B')) return [data]
  const keys: string[] = []
  let text = ''
  for (const character of data) {
    const code = character.codePointAt(0) ?? 0
    if (code >= 0x20 && code !== 0x7f) {
      text += character
      continue
    }
    if (text) keys.push(text)
    text = ''
    keys.push(character)
  }
  if (text) keys.push(text)
  return keys
}

/** Ink's input events. Its public types leave them out, so a guard finds them. */
function inputEvents(stdin: ReturnType<typeof useStdin>): EventEmitter | undefined {
  if (!('internal_eventEmitter' in stdin)) return undefined
  return stdin.internal_eventEmitter instanceof EventEmitter ? stdin.internal_eventEmitter : undefined
}

const routers = new WeakMap<EventEmitter, { holding: boolean }>()

/**
 * Keys typed while the app was busy (a key derivation blocks it) come in one
 * read, which Ink gives handlers as one input: they missed the Enter in
 * "password⏎". This splits such a read and gives Ink its keys again, one a
 * task: Ink handles each as a key press, and the screen it makes is drawn
 * before the next. Handlers skip the read itself (holding), and keys read
 * meanwhile wait their turn. One router per Ink app, before its other
 * listeners.
 */
function routeKeys(events: EventEmitter): void {
  if (routers.has(events)) return
  const router = { holding: false }
  const queue: string[] = []
  let replaying = false
  const replayNext = () => {
    const key = queue.shift()
    if (key === undefined) return
    try {
      replaying = true
      events.emit('input', key)
    } finally {
      replaying = false
      if (queue.length > 0) setTimeout(replayNext, 0)
    }
  }
  events.prependListener('input', (data: unknown) => {
    if (replaying || typeof data !== 'string') {
      router.holding = false
      return
    }
    const keys = splitKeys(data)
    router.holding = keys.length > 1 || queue.length > 0
    if (!router.holding) return
    if (queue.length === 0) setTimeout(replayNext, 0)
    queue.push(...keys)
  })
  routers.set(events, router)
}
