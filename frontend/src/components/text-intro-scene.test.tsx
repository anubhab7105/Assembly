/** @vitest-environment jsdom */

import { act, cleanup, render, screen } from "@testing-library/react"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import {
  installCanvas,
  installFrames,
  installIntersectionObserver,
  installMotionPreference,
  openObservers,
  restoreBrowser,
  setTabHidden,
} from "@/test-utils/browser-fakes"
import { TextIntroScene } from "./text-intro-scene"

vi.mock("next/navigation", () => ({ useRouter: () => ({ push: vi.fn() }) }))
vi.mock("@designcodeio/threeui/style.css", () => ({}))
vi.mock("@designcodeio/threeui", () => ({
  TYPOGRAPHY_VORTEX_FONT: "12px Rings",
  TypographyVortexCanvas: () => <div data-testid="vortex" />,
  TextPathStudies: () => <div data-testid="globe" />,
  RectangleButtons: ({ children }: { children: React.ReactNode }) => <button>{children}</button>,
}))

let frames: ReturnType<typeof installFrames>
let drawing: ReturnType<typeof installCanvas>

beforeEach(() => {
  installIntersectionObserver()
  frames = installFrames()
  drawing = installCanvas()
})

afterEach(() => {
  cleanup()
  drawing.restore()
  restoreBrowser()
})

function showScene(reduced = false) {
  const motion = installMotionPreference(reduced)
  const { container, unmount } = render(
    <div className="overflow-y-auto">
      <div>
        <TextIntroScene />
      </div>
    </div>
  )
  const wordmark = container.querySelector("canvas") as HTMLCanvasElement
  const frame = container.querySelector(".assembly-intro-frame") as HTMLElement
  // Three observers watch the whole scene: is it near, does the intro start, can it be seen.
  const observer = (test: (options: IntersectionObserverInit) => boolean) =>
    openObservers().find((one) => one.elements.has(frame) && test(one.options))
  const near = () => observer((options) => options.rootMargin !== undefined)
  const start = () => observer((options) => options.threshold !== undefined)
  const seen = () => observer((options) => Object.keys(options).length === 0)

  return {
    motion,
    unmount,
    near,
    scroller: container.firstElementChild,
    comeNear: () => act(() => near()?.send(true)),
    startIntro: () => act(() => start()?.send(true)),
    see: (visible: boolean) => act(() => seen()?.send(visible)),
    play: (...steps: number[]) => act(() => steps.forEach((step) => frames.run(step))),
    canvases: () => [
      screen.queryAllByTestId("vortex").length,
      screen.queryAllByTestId("globe").length,
    ],
    pictures: () => drawing.paints(wordmark),
    /** Where the letters are in the last picture. */
    letters: () => {
      const calls = drawing.calls(wordmark)
      return calls
        .slice(calls.findLastIndex((call) => call.name === "clearRect"))
        .filter((call) => call.name === "fillText")
    },
    ripple: () => drawing.strengths(wordmark),
    hasButton: () =>
      container.querySelector(".assembly-intro-button-container.is-visible") !== null,
  }
}

describe("TextIntroScene", () => {
  it("builds the vortex and the globe once, when the reader gets near", () => {
    const scene = showScene()
    expect(scene.canvases()).toEqual([0, 0])
    expect(scene.near()?.options).toEqual({ root: scene.scroller, rootMargin: "600px 0px" })

    act(() => scene.near()?.send(true, false))
    expect(scene.canvases()).toEqual([0, 0])

    scene.comeNear()
    expect(scene.canvases()).toEqual([1, 1])
    // Nothing takes them away again when the reader leaves.
    expect(scene.near()).toBeUndefined()
  })

  it("loads the font of the rings before the vortex needs it", () => {
    const load = vi.fn(() => Promise.reject(new Error("offline")))
    Object.defineProperty(document, "fonts", { configurable: true, value: { load } })
    const scene = showScene()
    expect(scene.canvases()).toEqual([0, 0])
    expect(load.mock.calls).toEqual([["12px Rings"]])
  })

  it("builds both after reduced motion is switched off", () => {
    const scene = showScene(true)
    act(() => scene.motion.set(false))
    scene.comeNear()
    expect(scene.canvases()).toEqual([1, 1])
  })

  it("plays in a browser without IntersectionObserver", () => {
    vi.stubGlobal("IntersectionObserver", undefined)
    const inView = { top: 0, bottom: 700 } as DOMRect
    const layout = vi.spyOn(Element.prototype, "getBoundingClientRect").mockReturnValue(inView)
    const scene = showScene()
    layout.mockRestore()
    expect(scene.canvases()).toEqual([1, 1])
    scene.play(16, 2100)
    expect(scene.hasButton()).toBe(true)
  })

  it("builds both when the intro starts first", () => {
    const scene = showScene()
    scene.startIntro()
    expect(scene.canvases()).toEqual([1, 1])
  })

  it("counts only the time in view, and shows the button when the intro is over", () => {
    const scene = showScene()
    scene.startIntro()
    scene.see(true)
    scene.play(16, 500, 500)
    scene.see(false)
    expect(frames.waiting).toBe(0)
    scene.play(10_000)

    scene.see(true)
    scene.play(16, 500, 500, 99)
    expect(scene.hasButton()).toBe(false)
    scene.play(1)
    expect(scene.hasButton()).toBe(true)
  })

  it("lets the letters fly in, and the ripple go on where it was", () => {
    const scene = showScene()
    scene.startIntro()
    scene.see(true)
    scene.play(16, 500)
    const early = scene.letters()
    scene.play(1600)
    expect(scene.letters()).not.toEqual(early)

    const before = scene.ripple()
    scene.see(false)
    scene.play(10_000)
    scene.see(true)
    scene.play(16)
    expect(scene.ripple()).toEqual(before)
    scene.play(16)
    const steps = scene.ripple().map((now, dot) => Math.abs(now - before[dot]))
    expect(Math.max(...steps)).toBeGreaterThan(0)
    expect(Math.max(...steps)).toBeLessThan(0.05)
  })

  it("ends on time at five frames per second", () => {
    const scene = showScene()
    scene.startIntro()
    scene.see(true)
    scene.play(16, ...Array(10).fill(200))
    expect(scene.hasButton()).toBe(false)
    scene.play(200)
    expect(scene.hasButton()).toBe(true)
  })

  it("pauses the ripple off screen and in a hidden tab, and doesn't replay the intro", () => {
    const scene = showScene()
    scene.startIntro()
    scene.see(true)
    scene.play(16, 2100)
    const before = scene.pictures()

    scene.see(false)
    scene.play(16)
    scene.see(true)
    act(() => setTabHidden(true))
    scene.play(16)
    expect(scene.pictures()).toBe(before)

    act(() => setTabHidden(false))
    scene.play(16)
    expect(scene.pictures()).toBe(before + 1)
    expect(scene.hasButton()).toBe(true)
  })

  it("shows the finished word and the button without canvases with reduced motion", () => {
    const scene = showScene(true)
    expect(scene.canvases()).toEqual([0, 0])
    expect(scene.pictures()).toBe(1)
    expect(scene.letters()).toHaveLength(7)
    expect(scene.hasButton()).toBe(true)
    expect(frames.waiting).toBe(0)
    expect(openObservers()).toHaveLength(0)
  })

  it("finishes at once when reduced motion is switched on during the intro", () => {
    const scene = showScene()
    scene.startIntro()
    scene.see(true)
    scene.play(16, 500)
    act(() => scene.motion.set(true))
    expect(scene.hasButton()).toBe(true)
    expect(scene.canvases()).toEqual([0, 0])
    expect(frames.waiting).toBe(0)
  })

  it("leaves nothing running after unmount", () => {
    const scene = showScene()
    scene.startIntro()
    scene.see(true)
    scene.play(16)
    scene.unmount()
    expect(frames.waiting).toBe(0)
    expect(openObservers()).toHaveLength(0)
    expect(scene.motion.listeners).toBe(0)
  })
})
