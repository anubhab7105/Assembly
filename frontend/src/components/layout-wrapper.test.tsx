describe("public site route classification", () => {
  it("renders the contributors directory as a public page", () => {
    expect(isPublicSitePathname("/contributors")).toBe(true);
  });

  it("keeps existing public routes outside the local-workspace gate", () => {
    expect(isPublicSitePathname("/")).toBe(true);
    expect(isPublicSitePathname("/science")).toBe(true);
    expect(isPublicSitePathname("/get-started")).toBe(true);
  });

  it("allows recognition and badge verification routes for hosted visitors", () => {
    expect(isPublicSitePathname("/recognition")).toBe(true);
    expect(isPublicSitePathname("/recognition/verify")).toBe(true);
  });

  it("does not classify application routes as public pages", () => {
    expect(isPublicSitePathname("/chat")).toBe(false);
    expect(isPublicSitePathname("/executions")).toBe(false);
    expect(isPublicSitePathname(null)).toBe(false);
  });
});

import { describe, it, expect, vi, beforeEach } from "vitest"
import { render, screen, fireEvent, waitFor } from "@testing-library/react"

let pathname = "/executions"
const listHistory = vi.fn()
const deleteHistory = vi.fn()
const importJSON = vi.fn()
const exportJSON = vi.fn()

vi.mock("@/lib/storage", () => ({
  storage: {
    listHistory: (...a: unknown[]) => listHistory(...a),
    deleteHistory: (...a: unknown[]) => deleteHistory(...a),
    importJSON: (...a: unknown[]) => importJSON(...a),
    exportJSON: (...a: unknown[]) => exportJSON(...a),
  },
}))
vi.mock("next/navigation", () => ({
  usePathname: () => pathname,
  useRouter: () => ({ push: vi.fn() }),
  useSearchParams: () => new URLSearchParams(),
}))
vi.mock("next/link", () => ({
  default: ({ href, children, ...rest }: { href: string; children: React.ReactNode }) => (
    <a href={href} {...rest}>{children}</a>
  ),
}))

import { isPublicSitePathname, SidebarContent } from "./layout-wrapper"
import { ToastProvider } from "@/components/ui/toast"

function renderSidebar() {
  return render(
    <ToastProvider>
      <SidebarContent />
    </ToastProvider>,
  )
}

describe("SidebarContent history import", () => {
  const summary = { added: 1, replaced: 0, kept: 0, leftOut: 0, metricsRemoved: 0, usageLeftOut: 0 }
  const choose = (text: () => Promise<string>) =>
    fireEvent.change(screen.getByLabelText("Import history JSON file"), {
      target: { files: [{ name: "history.json", type: "application/json", size: 2, text }] },
    })

  it("says why it asks a second time", async () => {
    listHistory.mockResolvedValue([])
    importJSON.mockImplementation(async (_text, confirm) => (await confirm(summary)) && (await confirm(summary)) && null)
    renderSidebar()
    choose(async () => "{}")
    await screen.findByText("Import this history file?")
    expect(screen.queryByText(/Your history or the free storage changed/)).toBeNull()
    fireEvent.click(screen.getByRole("button", { name: "Import 1 run" }))
    expect(await screen.findByText(/Your history or the free storage changed/)).toBeTruthy()
    fireEvent.click(screen.getByRole("button", { name: "Cancel" }))
    await waitFor(() => expect(screen.queryByText("Import this history file?")).toBeNull())
  })

  it("declines an open question when the page is left", async () => {
    listHistory.mockResolvedValue([])
    const answered = vi.fn()
    importJSON.mockImplementation(async (_text, confirm) => {
      answered(await confirm(summary))
      return null
    })
    const { unmount } = renderSidebar()
    choose(async () => "{}")
    expect(await screen.findByText("Import this history file?")).toBeTruthy()
    expect(answered).not.toHaveBeenCalled()
    unmount()
    await waitFor(() => expect(answered).toHaveBeenCalledWith(false))
  })

  it("declines when another page opens but the sidebar stays, and allows a new import there", async () => {
    listHistory.mockResolvedValue([])
    const answered = vi.fn()
    importJSON.mockImplementation(async (_text, confirm) => {
      answered(await confirm(summary))
      return null
    })
    const sidebar = <ToastProvider><SidebarContent /></ToastProvider>
    const { rerender } = render(sidebar)
    const goTo = (path: string) => {
      pathname = path
      rerender(<ToastProvider><SidebarContent /></ToastProvider>)
    }
    try {
      // The question is open.
      choose(async () => "{}")
      await screen.findByText("Import this history file?")
      goTo("/chat")
      await waitFor(() => expect(answered.mock.calls).toEqual([[false]]))
      await waitFor(() => expect(screen.queryByText("Import this history file?")).toBeNull())
      expect(await screen.findByText(/opened another page, so nothing was imported/)).toBeTruthy()

      // The file is still being read.
      let finishRead: (text: string) => void = () => {}
      choose(() => new Promise((resolve) => { finishRead = resolve }))
      goTo("/history")
      choose(async () => "{}")
      await screen.findByText("Import this history file?")
      finishRead("{}")
      await waitFor(() => expect(answered.mock.calls).toEqual([[false], [false]]))
      fireEvent.click(screen.getByRole("button", { name: "Import 1 run" }))
      await waitFor(() => expect(answered.mock.calls).toEqual([[false], [false], [true]]))
    } finally {
      pathname = "/executions"
    }
  })

  it("declines when the file is only read after the page was left", async () => {
    listHistory.mockResolvedValue([])
    const answered = vi.fn()
    importJSON.mockImplementation(async (_text, confirm) => {
      answered(await confirm(summary))
      return null
    })
    let finishRead: (text: string) => void = () => {}
    const { unmount } = renderSidebar()
    choose(() => new Promise((resolve) => { finishRead = resolve }))
    unmount()
    finishRead("{}")
    await waitFor(() => expect(answered).toHaveBeenCalledWith(false))
  })
})

describe("SidebarContent history loading", () => {
  beforeEach(() => {
    vi.clearAllMocks()
    vi.spyOn(console, "error").mockImplementation(() => {})
  })

  it("shows the empty state for a successful empty read", async () => {
    listHistory.mockResolvedValue([])
    renderSidebar()
    expect(await screen.findByText("No saved investigations")).toBeTruthy()
    expect(screen.queryByTestId("history-load-error")).toBeNull()
  })

  it("shows a recoverable error, not the empty state, when the read fails", async () => {
    listHistory.mockRejectedValue(new Error("IndexedDB unavailable"))
    renderSidebar()
    const alert = await screen.findByTestId("history-load-error")
    expect(alert.textContent).toContain("Could not load history")
    expect(screen.queryByText("No saved investigations")).toBeNull()
    expect(screen.getByRole("button", { name: "Retry" })).toBeTruthy()
  })

  it("retry re-reads history and recovers without mutating storage", async () => {
    listHistory.mockRejectedValueOnce(new Error("IndexedDB unavailable"))
    listHistory.mockResolvedValue([
      { id: "r1", question: "Recovered run", createdAt: 1 },
    ])
    renderSidebar()
    fireEvent.click(await screen.findByRole("button", { name: "Retry" }))
    expect(await screen.findByText("Recovered run")).toBeTruthy()
    await waitFor(() => expect(screen.queryByTestId("history-load-error")).toBeNull())
    expect(listHistory).toHaveBeenCalledTimes(2)
    expect(deleteHistory).not.toHaveBeenCalled()
    expect(importJSON).not.toHaveBeenCalled()
  })

  it("ignores an older history-change failure after Retry succeeds", async () => {
    let rejectOlderRead!: (reason: Error) => void
    let resolveRetryRead!: (items: { id: string; question: string }[]) => void

    listHistory
      .mockRejectedValueOnce(new Error("Initial read failed"))
      .mockImplementationOnce(() => new Promise((_resolve, reject) => {
        rejectOlderRead = reject
      }))
      .mockImplementationOnce(() => new Promise((resolve) => {
        resolveRetryRead = resolve
      }))

    renderSidebar()
    expect(await screen.findByTestId("history-load-error")).toBeTruthy()

    // Start an event-driven read, then supersede it with the user's Retry.
    window.dispatchEvent(new Event("assembly:history-change"))
    fireEvent.click(screen.getByRole("button", { name: "Retry" }))

    resolveRetryRead([{ id: "r2", question: "Recovered after retry" }])
    expect(await screen.findByText("Recovered after retry")).toBeTruthy()
    await waitFor(() => expect(screen.queryByTestId("history-load-error")).toBeNull())

    // The older request fails after Retry has already recovered successfully.
    rejectOlderRead(new Error("Stale history-change read failed"))
    await waitFor(() => expect(screen.getByText("Recovered after retry")).toBeTruthy())
    expect(screen.queryByTestId("history-load-error")).toBeNull()
    expect(listHistory).toHaveBeenCalledTimes(3)
  })
})
