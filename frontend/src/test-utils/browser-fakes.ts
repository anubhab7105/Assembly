import { vi } from "vitest"

/** Stands in for IntersectionObserver, which jsdom does not have. The test sends the entries. */
export class FakeIntersectionObserver {
  static all: FakeIntersectionObserver[] = []
  readonly elements = new Set<Element>()
  isClosed = false

  constructor(
    private readonly callback: IntersectionObserverCallback,
    readonly options: IntersectionObserverInit = {}
  ) {
    FakeIntersectionObserver.all.push(this)
  }

  observe(element: Element) {
    this.elements.add(element)
  }

  disconnect() {
    this.isClosed = true
  }

  /** Delivers one batch of entries. This also works after disconnect(), like a late entry. */
  send(...values: boolean[]) {
    const entries = values.map(
      (isIntersecting) => ({ isIntersecting }) as IntersectionObserverEntry
    )
    this.callback(entries, this as unknown as IntersectionObserver)
  }
}

export function installIntersectionObserver() {
  FakeIntersectionObserver.all = []
  vi.stubGlobal("IntersectionObserver", FakeIntersectionObserver)
}

export const openObservers = () => FakeIntersectionObserver.all.filter((one) => !one.isClosed)

/** The one open observer that watches this element and nothing else. */
export function observerOf(element: Element | null) {
  const found = openObservers().filter(
    (one) => one.elements.size === 1 && element !== null && one.elements.has(element)
  )
  if (found.length !== 1) throw new Error(`expected one open observer, found ${found.length}`)
  return found[0]
}

/** Replaces the animation frames. The test decides when the next one comes, and how late. */
export function installFrames() {
  const waiting = new Map<number, FrameRequestCallback>()
  let now = 1000
  let id = 0
  vi.stubGlobal("requestAnimationFrame", (callback: FrameRequestCallback) => {
    id += 1
    waiting.set(id, callback)
    return id
  })
  vi.stubGlobal("cancelAnimationFrame", (frame: number) => waiting.delete(frame))

  return {
    get waiting() {
      return waiting.size
    },
    get now() {
      return now
    },
    /** Lets time pass and runs the frames that wait, once each. */
    run(elapsedMs = 16) {
      now += elapsedMs
      for (const [frame, callback] of [...waiting]) {
        if (waiting.delete(frame)) callback(now)
      }
    },
  }
}

/** Replaces matchMedia by the reduced motion setting, which the test can switch. */
export function installMotionPreference(reduced = false) {
  const listeners = new Set<() => void>()
  const preference = {
    matches: reduced,
    addEventListener: (type: string, listener: () => void) =>
      type === "change" && listeners.add(listener),
    removeEventListener: (type: string, listener: () => void) =>
      type === "change" && listeners.delete(listener),
  }
  vi.stubGlobal("matchMedia", (query: string) => {
    if (query !== "(prefers-reduced-motion: reduce)") throw new Error(`unexpected query: ${query}`)
    return preference
  })

  return {
    get listeners() {
      return listeners.size
    },
    set(value: boolean) {
      preference.matches = value
      for (const listener of [...listeners]) listener()
    },
  }
}

export function setTabHidden(hidden: boolean) {
  Object.defineProperty(document, "hidden", { configurable: true, value: hidden })
  Object.defineProperty(document, "visibilityState", {
    configurable: true,
    value: hidden ? "hidden" : "visible",
  })
  document.dispatchEvent(new Event("visibilitychange"))
}

/** Puts back everything the functions above replaced. */
export function restoreBrowser() {
  vi.unstubAllGlobals()
  Reflect.deleteProperty(document, "fonts")
  Reflect.deleteProperty(document, "hidden")
  Reflect.deleteProperty(document, "visibilityState")
  FakeIntersectionObserver.all = []
}

export type CanvasCall = { name: string; args: unknown[] }

/**
 * jsdom has no canvas drawing. This gives every canvas a context that only writes down what is
 * called on it, and which fill styles are set.
 */
export function installCanvas() {
  const contexts = new Map<HTMLCanvasElement, { context: unknown; calls: CanvasCall[] }>()
  const results: Record<string, unknown> = {
    measureText: { width: 10 },
    createLinearGradient: { addColorStop: () => {} },
    createRadialGradient: { addColorStop: () => {} },
  }

  const recordOf = (canvas: HTMLCanvasElement) => {
    const known = contexts.get(canvas)
    if (known) return known
    const calls: CanvasCall[] = []
    const settings: Record<string, unknown> = { canvas }
    const context = new Proxy(settings, {
      get(target, name: string) {
        if (name in target) return target[name]
        return (...args: unknown[]) => {
          calls.push({ name, args })
          if (name === "getImageData") {
            const [, , width, height] = args as number[]
            return { data: new Uint8ClampedArray(width * height * 4).fill(255) }
          }
          return results[name]
        }
      },
      set(target, name: string, value: unknown) {
        target[name] = value
        if (name === "fillStyle") calls.push({ name, args: [value] })
        return true
      },
    })
    const record = { context, calls }
    contexts.set(canvas, record)
    return record
  }

  const spy = vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockImplementation(function (
    this: HTMLCanvasElement
  ) {
    return recordOf(this).context as never
  })

  return {
    canvases: () => [...contexts.keys()],
    calls: (canvas: HTMLCanvasElement) => recordOf(canvas).calls,
    /** How often the canvas was painted. Every painter here starts with one clearRect. */
    paints: (canvas: HTMLCanvasElement) =>
      recordOf(canvas).calls.filter((call) => call.name === "clearRect").length,
    /** How strong the see-through dots of the last picture are, the weakest first. */
    strengths: (canvas: HTMLCanvasElement) => {
      const { calls } = recordOf(canvas)
      return calls
        .slice(calls.findLastIndex((call) => call.name === "clearRect"))
        .filter((call) => call.name === "fillStyle" && String(call.args[0]).startsWith("rgba"))
        .map((call) => Number(String(call.args[0]).slice(0, -1).split(",").at(-1)))
        .sort((a, b) => a - b)
    },
    restore: () => spy.mockRestore(),
  }
}
