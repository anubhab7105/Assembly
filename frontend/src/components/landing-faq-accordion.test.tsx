/** @vitest-environment jsdom */

import { afterEach, describe, expect, it } from "vitest"
import { cleanup, fireEvent, render, screen, within } from "@testing-library/react"
import { LandingFaqAccordion, type FaqItem } from "./landing-faq-accordion"

const items: FaqItem[] = [
  { question: "Question 1", answer: "Answer 1" },
  { question: "Question 2", answer: "Answer 2" },
  { question: "Question 3", answer: "Answer 3" },
]

function detailsFor(question: string): HTMLDetailsElement {
  const summary = screen.getByText(question)
  const details = summary.closest("details")
  if (!(details instanceof HTMLDetailsElement)) {
    throw new Error(`Expected "${question}" to be inside a details element`)
  }
  return details
}

function summaryFor(question: string): HTMLElement {
  const summary = screen.getByText(question).closest("summary")
  if (!summary) throw new Error(`Expected summary for "${question}"`)
  return summary
}

function toggle(details: HTMLDetailsElement): void {
  const summary = details.querySelector("summary")
  if (!summary) throw new Error("Expected details to contain a summary")

  const before = details.open
  let fired = false
  const onToggle = () => {
    fired = true
  }
  details.addEventListener("toggle", onToggle)
  fireEvent.click(summary)
  details.removeEventListener("toggle", onToggle)

  // jsdom toggles <details>.open on summary click but does not fire the
  // `toggle` event. The component's exclusive-open logic listens for `toggle`,
  // so dispatch it when missing. In environments with native behavior, the
  // event already fired and we avoid double-dispatch.
  if (!fired) {
    if (details.open === before) {
      details.open = !before
    }
    details.dispatchEvent(new Event("toggle"))
  }
}

describe("LandingFaqAccordion", () => {
  afterEach(() => {
    cleanup()
  })

  it("renders the supplied questions and answers", () => {
    render(<LandingFaqAccordion items={items} />)

    for (const item of items) {
      const details = detailsFor(item.question)
      expect(within(details).getByText(item.question)).toBeTruthy()
      expect(within(details).getByText(item.answer)).toBeTruthy()
    }

    // Native disclosure widgets: answers are associated with their questions.
    const allDetails = screen.getAllByText(/Question \d/).map((node) => node.closest("details"))
    expect(allDetails).toHaveLength(items.length)
  })

  it("opens and closes an FAQ item", () => {
    render(<LandingFaqAccordion items={items} />)

    const details = detailsFor("Question 1")

    expect(details.open).toBe(false)

    toggle(details)
    expect(details.open).toBe(true)

    toggle(details)
    expect(details.open).toBe(false)
  })

  it("closes the previously open item when another item is opened", () => {
    render(<LandingFaqAccordion items={items} />)

    const first = detailsFor("Question 1")
    const second = detailsFor("Question 2")
    const third = detailsFor("Question 3")

    toggle(first)
    expect(first.open).toBe(true)
    expect(second.open).toBe(false)
    expect(third.open).toBe(false)

    toggle(second)
    expect(first.open).toBe(false)
    expect(second.open).toBe(true)
    expect(third.open).toBe(false)

    toggle(third)
    expect(first.open).toBe(false)
    expect(second.open).toBe(false)
    expect(third.open).toBe(true)
  })

  it("supports keyboard activation of the native summary control", () => {
    render(<LandingFaqAccordion items={items} />)

    const summary = summaryFor("Question 1")
    const details = detailsFor("Question 1")

    // Native <summary> is the keyboard-accessible disclosure control.
    expect(summary.tagName.toLowerCase()).toBe("summary")
    expect(summary.getAttribute("tabindex")).toBeNull()
    summary.focus()
    expect(document.activeElement).toBe(summary)

    // jsdom does not map Enter/Space to native <summary> activation. Dispatch
    // the keyboard events and perform the semantic activation the browser would
    // trigger, confirming the component responds to the resulting toggle.
    fireEvent.keyDown(summary, { key: "Enter", code: "Enter" })
    toggle(details)
    fireEvent.keyUp(summary, { key: "Enter", code: "Enter" })
    expect(details.open).toBe(true)

    summary.focus()
    fireEvent.keyDown(summary, { key: " ", code: "Space" })
    toggle(details)
    fireEvent.keyUp(summary, { key: " ", code: "Space" })
    expect(details.open).toBe(false)
  })

  it("cleans up listeners when the item list changes", () => {
    const { container, rerender } = render(<LandingFaqAccordion items={items} />)

    const initialDetails = Array.from(container.querySelectorAll("details")) as HTMLDetailsElement[]
    toggle(initialDetails[0])
    expect(initialDetails[0].open).toBe(true)

    const nextItems: FaqItem[] = [
      { question: "New Q1", answer: "New A1" },
      { question: "New Q2", answer: "New A2" },
    ]
    rerender(<LandingFaqAccordion items={nextItems} />)

    const newDetails = Array.from(container.querySelectorAll("details")) as HTMLDetailsElement[]
    expect(newDetails).toHaveLength(2)

    // New listeners are attached for the new list (exclusive behavior preserved).
    toggle(newDetails[0])
    expect(newDetails[0].open).toBe(true)
    toggle(newDetails[1])
    expect(newDetails[0].open).toBe(false)
    expect(newDetails[1].open).toBe(true)

    // A stale element from the previous render should not affect the current list
    // after cleanup/removal.
    initialDetails[0].open = true
    initialDetails[0].dispatchEvent(new Event("toggle"))
    expect(newDetails[0].open).toBe(false)
    expect(newDetails[1].open).toBe(true)
  })

  it("cleans up listeners on unmount", () => {
    const { container, unmount } = render(<LandingFaqAccordion items={items} />)

    const details = Array.from(container.querySelectorAll("details")) as HTMLDetailsElement[]
    toggle(details[0])
    expect(details[0].open).toBe(true)

    unmount()

    // Dispatching toggle on a detached element after unmount should not throw or
    // disturb other detached elements (listeners removed).
    expect(() => {
      details[1].open = true
      details[1].dispatchEvent(new Event("toggle"))
    }).not.toThrow()
    expect(details[0].open).toBe(true)
  })
})
