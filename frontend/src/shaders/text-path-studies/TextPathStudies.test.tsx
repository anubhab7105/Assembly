import { renderToStaticMarkup } from "react-dom/server"
import { describe, expect, it } from "vitest"
import { TextPathStudies, type TextPathStudiesVariant } from "./TextPathStudies"

// Measures a logo in 5,656 steps while the page loads. Only Outline Typeflow draws it.
const OUTLINE = "var lines = polylines(D_OPENAI, 0.05);"
const modes = ["dark", "light"] as const

const pageOf = (variant: TextPathStudiesVariant, mode: "dark" | "light") =>
  renderToStaticMarkup(<TextPathStudies variant={variant} mode={mode} />)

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
