import { describe, expect, it } from "vitest"
import { buildFollowUpQuestion, MAX_REQUEST_QUESTION_CHARS } from "./follow-up-context"

describe("buildFollowUpQuestion", () => {
  it("returns the trimmed current question unchanged when there are no prior turns", () => {
    expect(buildFollowUpQuestion("  What is Assembly?  ", [])).toBe("What is Assembly?")
  })

  it("includes prior turn Q&A context in follow-up requests within the 2000-character limit", () => {
    const prompt = buildFollowUpQuestion("What about its latency?", [
      { question: "Compare Groq and Gemini", answer: "Groq is faster for small prompts while Gemini handles long context." },
    ])

    expect(prompt).toContain("Prior conversation context:")
    expect(prompt).toContain("Compare Groq and Gemini")
    expect(prompt).toContain("Groq is faster for small prompts")
    expect(prompt).toContain("Follow-up question:\nWhat about its latency?")
    expect(prompt.length).toBeLessThanOrEqual(MAX_REQUEST_QUESTION_CHARS)
  })

  it("prioritizes the most recent turns and respects maxChars even with long histories", () => {
    const turns = Array.from({ length: 10 }, (_, idx) => ({
      question: `Question ${idx + 1}: ${"x".repeat(120)}`,
      answer: `Answer ${idx + 1}: ${"y".repeat(300)}`,
    }))

    const prompt = buildFollowUpQuestion("Latest follow-up?", turns)
    expect(prompt.length).toBeLessThanOrEqual(MAX_REQUEST_QUESTION_CHARS)
    expect(prompt).toContain("Question 10:")
    expect(prompt).toContain("Follow-up question:\nLatest follow-up?")
  })
})
