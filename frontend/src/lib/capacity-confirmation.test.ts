import { describe, expect, it } from "vitest"
import { requiresCapacityConfirmation } from "./capacity-confirmation"

describe("requiresCapacityConfirmation", () => {
  it("asks for confirmation when preflight proposes a smaller tier", () => {
    expect(requiresCapacityConfirmation(5, 3)).toBe(true)
  })

  it("does not ask when the requested tier remains feasible", () => {
    expect(requiresCapacityConfirmation(5, 5)).toBe(false)
  })

  it("accepts a proposal that still matches current capacity", () => {
    expect(requiresCapacityConfirmation(5, 3, 3)).toBe(false)
  })

  it("re-prompts when capacity recovers after a smaller proposal was accepted", () => {
    expect(requiresCapacityConfirmation(5, 5, 3)).toBe(true)
  })

  it("re-prompts when the current proposal differs from the accepted tier", () => {
    expect(requiresCapacityConfirmation(5, 3, 5)).toBe(true)
  })
})
