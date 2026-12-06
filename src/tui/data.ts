import { useEffect, useEffectEvent, useState } from 'react'
import { useAppState } from './state'

/** What useLoad gives a panel. */
export type Loaded<T> = {
  /** The last data loaded for this key; undefined until the first lands. */
  data: T | undefined
  /** A load for this key and app revision is still running. */
  loading: boolean
}

/**
 * Data a panel shows, loaded in the background: when the panel mounts, again
 * whenever `key` changes, and after every change in the app (app.revision).
 * `data` is undefined until the first load for this key lands, so a panel
 * never shows another wallet's data; a reload keeps the last data until the
 * new one lands. A failure keeps the last data and shows on the problem line,
 * or goes to `onError` (to show it in the panel). With `skip`, nothing loads.
 *
 * Use it instead of an effect that loads and sets state: the effect would
 * have to list app.revision without reading it, and reset state when the key
 * changes, which renders twice.
 */
export function useLoad<T>(
  key: string,
  load: () => Promise<T>,
  { skip = false, onError }: { skip?: boolean; onError?: (error: unknown) => void } = {},
): Loaded<T> {
  const { revision, fail } = useAppState()
  const [loaded, setLoaded] = useState<{ key: string; revision: number; data: T | undefined }>()
  const read = useEffectEvent(load)
  const failed = useEffectEvent((error: unknown) => (onError ?? fail)(error))
  useEffect(() => {
    if (skip) return undefined
    let live = true
    read()
      .then((data) => {
        if (live) setLoaded({ key, revision, data })
      })
      .catch((error: unknown) => {
        if (!live) return
        // Settled, with the last data for this key.
        setLoaded((last) => ({ key, revision, data: last?.key === key ? last.data : undefined }))
        failed(error)
      })
    return () => {
      live = false
    }
  }, [key, revision, skip])
  const current = loaded?.key === key ? loaded : undefined
  return { data: current?.data, loading: !skip && current?.revision !== revision }
}

/** A new value, or a function of the current one, as for useState. T can't be a function. */
export type Update<T> = T | ((current: T) => T)

const isFunction = <T>(update: Update<T>): update is (current: T) => T => typeof update === 'function'

/**
 * State that belongs to one `key`, such as a form for one wallet on one chain.
 * Once the key changes it reads as `carry(the old value)` until it's set
 * again. Use it instead of an effect that resets state when the key changes,
 * which renders twice.
 */
export function useStateFor<T>(key: string, carry: (old: T) => T, initial: T): [T, (update: Update<T>) => void] {
  const [state, setState] = useState({ key, value: initial })
  const value = state.key === key ? state.value : carry(state.value)
  const set = (update: Update<T>) =>
    setState((s) => {
      const current = s.key === key ? s.value : carry(s.value)
      return { key, value: isFunction(update) ? update(current) : update }
    })
  return [value, set]
}
