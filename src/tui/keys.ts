import { type Key, useInput } from 'ink'
import { useLayoutEffect, useRef } from 'react'
import { useAppState } from './state'

/** A key handler. It may be async: see useKeys. */
export type KeyHandler = (input: string, key: Key) => void | Promise<unknown>

/**
 * Ink's useInput, for this app: use it instead. Ink doesn't wait for an async
 * handler, so its failure would go uncaught and end the app; here it shows on
 * the app's problem line (catch it yourself to show it in the panel instead).
 *
 * isActive is read when a key comes, as of the screen drawn last. Ink attaches
 * and detaches its listener in an effect, which React can leave to a later
 * task than the one that drew the screen (after async work, when the render was
 * slow). A key pressed in between was lost by a panel just turned on (a
 * result's "any key to go back") or reached one just turned off.
 */
export function useKeys(handler: KeyHandler, options?: { isActive?: boolean }): void {
  const { fail } = useAppState()
  const active = useRef(options?.isActive !== false)
  useLayoutEffect(() => {
    active.current = options?.isActive !== false
  })
  useInput((input, key) => {
    if (!active.current) return
    const result = handler(input, key)
    if (result instanceof Promise) result.catch(fail)
  })
}
