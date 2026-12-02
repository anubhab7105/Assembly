"use client"

import { useEffect, useSyncExternalStore } from "react"
import { Moon, Sun } from "lucide-react"

type Theme = "light" | "dark"

const STORAGE_KEY = "assembly:theme"
const THEME_EVENT = "assembly:theme-change"
let memoryTheme: Theme | null = null

export function getThemeSnapshot(): Theme {
  try {
    const stored = window.localStorage.getItem(STORAGE_KEY)
    if (stored === "light" || stored === "dark") return stored
  } catch {
    return memoryTheme ?? "dark"
  }
  return memoryTheme ?? "dark"
}

function getServerThemeSnapshot(): Theme {
  return "dark"
}

function subscribeTheme(onStoreChange: () => void) {
  const handleStorage = (event: StorageEvent) => {
    if (event.key !== null && event.key !== STORAGE_KEY) return
    onStoreChange()
  }
  window.addEventListener(THEME_EVENT, onStoreChange)
  window.addEventListener("storage", handleStorage)
  return () => {
    window.removeEventListener(THEME_EVENT, onStoreChange)
    window.removeEventListener("storage", handleStorage)
  }
}

function subscribeHydration() {
  return () => {}
}

function getHydrationSnapshot() {
  return true
}

function getServerHydrationSnapshot() {
  return false
}

function applyTheme(theme: Theme) {
  memoryTheme = theme
  const pathname = typeof window !== "undefined" ? window.location.pathname : ""
  if (pathname === "/" || pathname === "/science") {
    document.documentElement.classList.add("dark")
  } else {
    document.documentElement.classList.toggle("dark", theme === "dark")
  }
  try {
    window.localStorage.setItem(STORAGE_KEY, theme)
  } catch {
    // The in-memory selection keeps the current page usable without browser storage.
  }
  window.dispatchEvent(new CustomEvent<Theme>(THEME_EVENT, { detail: theme }))
}

export function ThemeToggle({ className = "" }: { className?: string }) {
  const theme = useSyncExternalStore(subscribeTheme, getThemeSnapshot, getServerThemeSnapshot)
  const hydrated = useSyncExternalStore(
    subscribeHydration,
    getHydrationSnapshot,
    getServerHydrationSnapshot,
  )

  useEffect(() => {
    if (!hydrated) return
    document.documentElement.classList.toggle("dark", theme === "dark")
  }, [hydrated, theme])

  const toggle = () => applyTheme(theme === "dark" ? "light" : "dark")

  return (
    <button
      type="button"
      onClick={toggle}
      className={className}
      aria-label={theme === "dark" ? "Switch to light mode" : "Switch to dark mode"}
      title={theme === "dark" ? "Switch to light mode" : "Switch to dark mode"}
    >
      {theme === "dark" ? <Sun className="size-4" /> : <Moon className="size-4" />}
    </button>
  )
}
