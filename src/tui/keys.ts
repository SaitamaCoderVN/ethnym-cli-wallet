import { type Key, useInput } from 'ink'
import { useAppState } from './state'

/** A key handler. It may be async: see useKeys. */
export type KeyHandler = (input: string, key: Key) => void | Promise<unknown>

/**
 * Ink's useInput, for this app: use it instead. Ink doesn't wait for an async
 * handler, so its failure would go uncaught and end the app; here it shows on
 * the app's problem line (catch it yourself to show it in the panel instead).
 */
export function useKeys(handler: KeyHandler, options?: { isActive?: boolean }): void {
  const { fail } = useAppState()
  useInput((input, key) => {
    const result = handler(input, key)
    if (result instanceof Promise) result.catch(fail)
  }, options)
}
