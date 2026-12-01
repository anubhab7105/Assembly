import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react"
import { ThemeToggle } from "./theme-toggle"

describe("ThemeToggle", () => {
  beforeEach(() => {
    window.localStorage.clear()
    document.documentElement.classList.remove("dark")
  })

  afterEach(() => {
    cleanup()
    document.documentElement.classList.remove("dark")
  })

  it("keeps the latest selection in memory when browser storage is unavailable", () => {
    window.localStorage.setItem("assembly:theme", "light")
    render(
      <>
        <ThemeToggle />
        <ThemeToggle />
      </>,
    )

    const getItem = vi.spyOn(Storage.prototype, "getItem").mockImplementation(() => {
      throw new Error("Storage is unavailable")
    })
    const setItem = vi.spyOn(Storage.prototype, "setItem").mockImplementation(() => {
      throw new Error("Storage is unavailable")
    })

    fireEvent.click(screen.getAllByRole("button", { name: "Switch to dark mode" })[0])

    expect(document.documentElement.classList.contains("dark")).toBe(true)
    expect(screen.getAllByRole("button", { name: "Switch to light mode" })).toHaveLength(2)

    render(<ThemeToggle />)
    expect(screen.getAllByRole("button", { name: "Switch to light mode" })).toHaveLength(3)

    getItem.mockRestore()
    setItem.mockRestore()
    fireEvent.click(screen.getAllByRole("button", { name: "Switch to light mode" })[0])
    expect(document.documentElement.classList.contains("dark")).toBe(false)
  })

  it("persists the chosen theme and synchronizes multiple controls", () => {
    render(
      <>
        <ThemeToggle />
        <ThemeToggle />
      </>,
    )

    const toggles = screen.getAllByRole("button", { name: "Switch to dark mode" })
    expect(toggles).toHaveLength(2)

    fireEvent.click(toggles[0])

    expect(document.documentElement.classList.contains("dark")).toBe(true)
    expect(window.localStorage.getItem("assembly:theme")).toBe("dark")
    expect(screen.getAllByRole("button", { name: "Switch to light mode" })).toHaveLength(2)
  })

  it("restores the saved preference when mounted", async () => {
    window.localStorage.setItem("assembly:theme", "dark")
    render(<ThemeToggle />)

    await waitFor(() => {
      expect(document.documentElement.classList.contains("dark")).toBe(true)
    })
    expect(screen.getByRole("button", { name: "Switch to light mode" })).toBeTruthy()
  })

  it("synchronizes theme across tabs on assembly:theme storage events and ignores unrelated keys", async () => {
    window.localStorage.setItem("assembly:theme", "light")
    render(<ThemeToggle />)

    await waitFor(() => {
      expect(document.documentElement.classList.contains("dark")).toBe(false)
    })
    const initialButton = screen.getByRole("button", { name: "Switch to dark mode" })
    expect(initialButton.querySelector(".lucide-moon")).toBeTruthy()

    window.localStorage.setItem("assembly:theme", "dark")
    act(() => {
      window.dispatchEvent(
        new StorageEvent("storage", {
          key: "assembly:theme",
          newValue: "dark",
          oldValue: "light",
          storageArea: window.localStorage,
        }),
      )
    })

    await waitFor(() => {
      expect(document.documentElement.classList.contains("dark")).toBe(true)
    })
    const darkButton = screen.getByRole("button", { name: "Switch to light mode" })
    expect(darkButton.querySelector(".lucide-sun")).toBeTruthy()
    expect(darkButton.querySelector(".lucide-moon")).toBeNull()

    window.localStorage.setItem("assembly:theme", "light")
    act(() => {
      window.dispatchEvent(
        new StorageEvent("storage", {
          key: "assembly:theme",
          newValue: "light",
          oldValue: "dark",
          storageArea: window.localStorage,
        }),
      )
    })

    await waitFor(() => {
      expect(document.documentElement.classList.contains("dark")).toBe(false)
    })
    const lightButton = screen.getByRole("button", { name: "Switch to dark mode" })
    expect(lightButton.querySelector(".lucide-moon")).toBeTruthy()
    expect(lightButton.querySelector(".lucide-sun")).toBeNull()

    act(() => {
      window.dispatchEvent(
        new StorageEvent("storage", {
          key: "unrelated:key",
          newValue: "dark",
          storageArea: window.localStorage,
        }),
      )
    })

    expect(document.documentElement.classList.contains("dark")).toBe(false)
    expect(screen.getByRole("button", { name: "Switch to dark mode" }).querySelector(".lucide-moon")).toBeTruthy()
  })
})
