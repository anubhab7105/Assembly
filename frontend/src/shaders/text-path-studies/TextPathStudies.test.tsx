/** @vitest-environment jsdom */

import { renderToStaticMarkup } from "react-dom/server"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import {
  installFrames,
  installIntersectionObserver,
  observerOf,
  restoreBrowser,
} from "@/test-utils/browser-fakes"
import { TextPathStudies, type TextPathStudiesVariant } from "./TextPathStudies"

// Measures a logo in 5,656 steps while the page loads. Only Outline Typeflow draws it.
const OUTLINE = "var lines = polylines(D_OPENAI, 0.05);"
const modes = ["dark", "light"] as const

/** The page inside the frame. A document that was only parsed doesn't load it. */
function pageOf(variant: TextPathStudiesVariant, mode: "dark" | "light") {
  const markup = renderToStaticMarkup(<TextPathStudies variant={variant} mode={mode} />)
  const frame = new DOMParser().parseFromString(markup, "text/html").querySelector("iframe")
  return frame?.getAttribute("srcdoc") ?? ""
}

describe("TextPathStudies", () => {
  it.each(["globe-study", "morphing-glyph-cloud", "cloth-study"] as const)(
    "leaves the hidden logo outline out of %s",
    (variant) => {
      for (const mode of modes) {
        const page = pageOf(variant, mode)
        expect(page).not.toContain(OUTLINE)
        expect(page).toContain("var lines = [];")
      }
    }
  )

  it("keeps the outline in the figure that draws it", () => {
    for (const mode of modes) expect(pageOf("outline-typeflow", mode)).toContain(OUTLINE)
  })

  it("keeps the ink and the pixel density that the figures get", () => {
    for (const variant of ["morphing-glyph-cloud", "outline-typeflow"] as const) {
      const page = pageOf(variant, "light")
      expect(page).toContain("38,40,48")
      expect(page).toContain("var dpr = Math.min(2.5, Math.max(2, window.devicePixelRatio || 1));")
    }
  })

  // These two come from another page, which has no such outline to replace.
  it.each(["ripple-study", "ball-study"] as const)("still builds %s", (variant) => {
    for (const mode of modes) expect(pageOf(variant, mode)).toContain("Math.min(s.w, s.h)")
  })
})

describe("the loop inside the frame", () => {
  let frames: ReturnType<typeof installFrames>

  beforeEach(() => {
    installIntersectionObserver()
    frames = installFrames()
  })
  afterEach(restoreBrowser)

  /** Runs the loop of the real page, with figures that only count how often they are drawn. */
  function startLoop(variant: TextPathStudiesVariant) {
    const page = pageOf(variant, "dark")
    const loop = page.slice(
      page.indexOf("/* ---------- loop ---------- */"),
      page.indexOf("function onResize(){")
    )
    const figures = /var studies = \[(.+)\]/.exec(loop)?.[1].split(", ") ?? []
    const draw = vi.fn()
    const figure = { draw, s: { w: 1, base: () => {} } }
    const tab = Object.assign(new EventTarget(), {
      hidden: false,
      documentElement: document.documentElement,
    })
    new Function("document", ...figures, loop)(tab, ...figures.map(() => figure))
    return {
      pictures: () => draw.mock.calls.length / figures.length,
      setHidden: (hidden: boolean) => {
        tab.hidden = hidden
        tab.dispatchEvent(new Event("visibilitychange"))
      },
    }
  }

  // One figure from each of the two pages.
  it.each(["globe-study", "ripple-study"] as const)("draws %s only while it is seen", (variant) => {
    const { pictures, setHidden } = startLoop(variant)
    const observer = observerOf(document.documentElement)
    expect(frames.waiting).toBe(0)
    observer.send(false)
    frames.run()
    expect(pictures()).toBe(0)

    observer.send(false, true)
    frames.run()
    frames.run()
    expect(pictures()).toBe(2)

    setHidden(true)
    expect(frames.waiting).toBe(0)
    setHidden(false)
    observer.send(true)
    expect(frames.waiting).toBe(1)

    observer.send(true, false)
    expect(frames.waiting).toBe(0)
    setHidden(false)
    frames.run()
    expect(pictures()).toBe(2)
  })

  it("draws without IntersectionObserver, and pauses in a hidden tab", () => {
    vi.stubGlobal("IntersectionObserver", undefined)
    const { pictures, setHidden } = startLoop("globe-study")
    frames.run()
    expect(pictures()).toBe(1)
    setHidden(true)
    expect(frames.waiting).toBe(0)
  })
})
