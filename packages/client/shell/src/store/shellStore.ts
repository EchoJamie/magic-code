import { useCallback, useRef, useSyncExternalStore } from 'react'
import type { Shell } from '../shell.ts'
import type { ShellView } from '../view.ts'

export type SliceSelector<T> = (view: ShellView) => T
export type SliceEquality<T> = (prev: T, next: T) => boolean

export type ShellStore = {
  readonly getView: () => ShellView
  readonly subscribe: (listener: () => void) => () => void
  readonly select: <T>(selector: SliceSelector<T>) => T
}

/**
 * Fine-grained slice store wrapping `Shell` subscriptions so React subtrees only
 * re-render when their own selected slice changes (`store/` §6.1).
 */
export function createShellStore(shell: Pick<Shell, 'getView' | 'subscribe'>): ShellStore {
  return {
    getView: shell.getView,
    subscribe: shell.subscribe,
    select: <T,>(selector: SliceSelector<T>): T => selector(shell.getView()),
  }
}

/** Hook helper backed by `useSyncExternalStore` with memoized equality filtering. */
export function useShellSlice<T>(
  store: ShellStore,
  selector: SliceSelector<T>,
  isEqual: SliceEquality<T> = Object.is,
): T {
  const cached = useRef<{ initialized: boolean; value: T }>({
    initialized: false,
    value: undefined as unknown as T,
  })

  const getSnapshot = useCallback((): T => {
    const next = selector(store.getView())
    if (!cached.current.initialized || !isEqual(cached.current.value, next)) {
      cached.current = { initialized: true, value: next }
    }
    return cached.current.value
  }, [store, selector, isEqual])

  return useSyncExternalStore(store.subscribe, getSnapshot, getSnapshot)
}
