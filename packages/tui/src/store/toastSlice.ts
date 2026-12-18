import type { ToastState } from '../view.ts'

export type ToastEntry = ToastState & {
  readonly id: number
}

export type ToastSlice = {
  readonly current: ToastEntry | null
  readonly queue: readonly ToastEntry[]
}

export type ToastController = {
  readonly show: (toast: ToastState) => void
  readonly sync: (toast: ToastState | null | undefined) => void
  readonly clear: () => void
  readonly dispose: () => void
  readonly getSlice: () => ToastSlice
}

/**
 * Transient Toast lifecycle controller: manages auto-dismiss timer (`unref()`)
 * and FIFO queue without coupling timer state directly into `shell.ts`.
 */
export function createToastController(options: {
  readonly durationMs?: number | undefined
  readonly onChange: (toast: ToastState | null) => void
}): ToastController {
  const durationMs = options.durationMs ?? 2200
  let nextId = 1
  let slice: ToastSlice = { current: null, queue: [] }
  let timer: ReturnType<typeof setTimeout> | undefined
  let disposed = false

  const stopTimer = (): void => {
    if (timer !== undefined) {
      clearTimeout(timer)
      timer = undefined
    }
  }

  const scheduleDismiss = (entry: ToastEntry | null): void => {
    stopTimer()
    if (disposed || entry === null) return
    timer = setTimeout(() => {
      timer = undefined
      if (disposed || slice.current?.id !== entry.id) return
      const [next, ...rest] = slice.queue
      if (next !== undefined) {
        slice = { current: next, queue: rest }
        scheduleDismiss(next)
        options.onChange({ message: next.message, tone: next.tone })
      } else {
        slice = { current: null, queue: [] }
        options.onChange(null)
      }
    }, durationMs)
    timer.unref?.()
  }

  const show = (toast: ToastState): void => {
    if (disposed) return
    const entry: ToastEntry = { id: nextId++, message: toast.message, tone: toast.tone }
    slice = { current: entry, queue: [] }
    scheduleDismiss(entry)
    options.onChange(toast)
  }

  const sync = (toast: ToastState | null | undefined): void => {
    if (disposed) return
    if (toast == null) {
      slice = { current: null, queue: [] }
      stopTimer()
      return
    }
    if (slice.current !== null && slice.current.message === toast.message && slice.current.tone === toast.tone) {
      return
    }
    const entry: ToastEntry = { id: nextId++, message: toast.message, tone: toast.tone }
    slice = { current: entry, queue: [] }
    scheduleDismiss(entry)
  }

  const clear = (): void => {
    stopTimer()
    slice = { current: null, queue: [] }
    if (!disposed) options.onChange(null)
  }

  const dispose = (): void => {
    disposed = true
    stopTimer()
    slice = { current: null, queue: [] }
  }

  return {
    show,
    sync,
    clear,
    dispose,
    getSlice: () => slice,
  }
}
