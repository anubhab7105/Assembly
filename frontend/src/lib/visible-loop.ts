/**
 * Calls `onChange` when the reader starts or stops seeing the element: any part of it is on screen
 * and the tab is not hidden. It starts from "not visible", so the first call is always `true`.
 * Returns a function that stops watching.
 */
export function watchVisible(element: Element, onChange: (visible: boolean) => void): () => void {
  const canObserve = typeof IntersectionObserver !== "undefined"
  let onScreen = !canObserve
  let visible = false
  let stopped = false

  const update = () => {
    const next = onScreen && !document.hidden
    if (stopped || next === visible) return
    visible = next
    onChange(next)
  }

  let observer: IntersectionObserver | null = null
  if (canObserve) {
    observer = new IntersectionObserver((entries) => {
      // Several entries can arrive together. Only the last one is up to date.
      onScreen = entries[entries.length - 1].isIntersecting
      update()
    })
    observer.observe(element)
  }
  document.addEventListener("visibilitychange", update)
  update()

  return () => {
    // The observer can still deliver an entry after disconnect().
    stopped = true
    observer?.disconnect()
    document.removeEventListener("visibilitychange", update)
  }
}

/**
 * Calls `onFrame` once per animation frame while the reader can see the element. `elapsedMs` is the
 * time since the previous call. It is 0 in the first call after a pause, so an animation that adds
 * it up goes on where it stopped. Returns a function that stops the loop.
 */
export function startVisibleLoop(
  element: Element,
  onFrame: (elapsedMs: number, now: number) => void
): () => void {
  let frame: number | null = null
  let last: number | null = null

  const step = (now: number) => {
    const elapsedMs = last === null ? 0 : now - last
    last = now
    // Asked for first, so that onFrame can stop the loop.
    frame = requestAnimationFrame(step)
    onFrame(elapsedMs, now)
  }

  const cancel = () => {
    if (frame !== null) cancelAnimationFrame(frame)
    frame = null
    last = null
  }

  const stopWatching = watchVisible(element, (visible) => {
    if (visible) frame = requestAnimationFrame(step)
    else cancel()
  })

  return () => {
    stopWatching()
    cancel()
  }
}
