/** @vitest-environment jsdom */

import { act, cleanup, fireEvent, render, screen } from "@testing-library/react"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import {
  installIntersectionObserver,
  installMotionPreference,
  observerOf,
  openObservers,
  restoreBrowser,
  setTabHidden,
} from "@/test-utils/browser-fakes"
import { AssemblyHeroExperience } from "./assembly-hero-experience"

vi.mock("./brand-orbs-orbit-canvas", () => ({ BrandOrbsOrbitCanvas: () => null }))

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] })
  installIntersectionObserver()
})

afterEach(() => {
  cleanup()
  vi.useRealTimers()
  restoreBrowser()
})

function showHero(reduced = false) {
  const motion = installMotionPreference(reduced)
  const { container, unmount } = render(<AssemblyHeroExperience />)
  const strip = container.querySelector(".product-carousel-wrap")
  return {
    motion,
    unmount,
    see: (visible: boolean) => act(() => observerOf(strip).send(visible)),
    wait: (ms: number) => act(() => void vi.advanceTimersByTime(ms)),
    active: () =>
      screen.getAllByRole("button").findIndex((tab) => tab.getAttribute("aria-pressed") === "true"),
  }
}

describe("step tabs of the landing page", () => {
  it("rotate only while they can be seen", () => {
    const hero = showHero()
    hero.wait(10_000)
    expect(hero.active()).toBe(0)

    hero.see(true)
    hero.wait(2400)
    expect(hero.active()).toBe(1)

    hero.see(false)
    hero.wait(10_000)
    expect(hero.active()).toBe(1)

    hero.see(true)
    act(() => setTabHidden(true))
    hero.wait(10_000)
    expect(hero.active()).toBe(1)
  })

  it("keep the current step for the full time after coming back", () => {
    const hero = showHero()
    hero.see(true)
    hero.wait(2300)
    hero.see(false)
    hero.see(true)
    hero.wait(2399)
    expect(hero.active()).toBe(0)
    hero.wait(1)
    expect(hero.active()).toBe(1)
  })

  it("stay still out of sight when reduced motion is switched off", () => {
    const hero = showHero(true)
    act(() => hero.motion.set(false))
    hero.wait(10_000)
    expect(hero.active()).toBe(0)
  })

  it("stand still with reduced motion, but can still be picked", () => {
    const hero = showHero(true)
    hero.see(true)
    hero.wait(10_000)
    expect(hero.active()).toBe(0)

    fireEvent.click(screen.getByRole("button", { name: "Evidence Gathering When Relevant" }))
    expect(hero.active()).toBe(3)

    act(() => hero.motion.set(false))
    hero.wait(2400)
    expect(hero.active()).toBe(4)

    act(() => hero.motion.set(true))
    hero.wait(10_000)
    expect(hero.active()).toBe(4)
  })

  it("leave no timer, observer or listener behind after unmount", () => {
    const hero = showHero()
    hero.see(true)
    expect(vi.getTimerCount()).toBe(1)
    hero.unmount()
    expect(vi.getTimerCount()).toBe(0)
    expect(openObservers()).toHaveLength(0)
    expect(hero.motion.listeners).toBe(0)
  })
})
