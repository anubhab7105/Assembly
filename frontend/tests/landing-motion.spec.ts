import { expect as baseExpect, test, type Frame, type Page } from "@playwright/test"

// CI draws these canvases without a graphics chip, on two cores.
const expect = baseExpect.configure({ timeout: 15_000 })

// What moves on the landing page, and only while it can be seen. The page scrolls inside an
// element, not in the window.
const PHONE = { width: 412, height: 823 }

declare global {
  interface Window {
    paints: Map<string, number>
    outlineSteps: number
    waitingFrames: Set<number>
  }
}

/**
 * Counts how often each canvas of the landing page is painted. Every painter clears it first. The
 * globe has a window of its own, with its own counts.
 */
async function countPaints(page: Page) {
  await page.addInitScript(() => {
    window.paints = new Map()
    window.outlineSteps = 0
    window.waitingFrames = new Set()
    const places = {
      ring: ".intro-orbit-canvas",
      headerMark: ".assembly-landing-header canvas",
      footerMark: ".assembly-rich-footer canvas",
      wordmark: ".assembly-intro-kinetic-canvas",
      vortex: ".assembly-intro-vortex-layer canvas",
      globe: "#globe",
    }
    const clear = CanvasRenderingContext2D.prototype.clearRect
    CanvasRenderingContext2D.prototype.clearRect = function (...box) {
      const place = Object.entries(places).find(([, selector]) =>
        this.canvas.matches(selector)
      )?.[0]
      if (place) window.paints.set(place, (window.paints.get(place) ?? 0) + 1)
      return clear.apply(this, box)
    }
    const measure = SVGGeometryElement.prototype.getPointAtLength
    SVGGeometryElement.prototype.getPointAtLength = function (distance) {
      window.outlineSteps += 1
      return measure.call(this, distance)
    }
    const request = window.requestAnimationFrame
    window.requestAnimationFrame = (callback) => {
      const id = request.call(window, (now) => {
        window.waitingFrames.delete(id)
        callback(now)
      })
      window.waitingFrames.add(id)
      return id
    }
    const cancel = window.cancelAnimationFrame
    window.cancelAnimationFrame = (id) => {
      window.waitingFrames.delete(id)
      cancel.call(window, id)
    }
  })
}

/** What is painted during the next ten frames, and how often. */
const paintsInTenFrames = (page: Page) =>
  page.evaluate(async () => {
    const nextFrame = () => new Promise((resolve) => requestAnimationFrame(resolve))
    await nextFrame()
    window.paints.clear()
    for (let count = 0; count < 10; count += 1) await nextFrame()
    return Object.fromEntries(window.paints)
  })

const paintedPlaces = async (page: Page) => Object.keys(await paintsInTenFrames(page)).sort()

const goTo = (page: Page, id: string) =>
  page.evaluate((target) => {
    document.getElementById(target)?.scrollIntoView({ block: "start", behavior: "instant" })
  }, id)

async function globeOf(page: Page) {
  const element = await page.locator(".assembly-intro-globe-center iframe").elementHandle()
  const frame = await element?.contentFrame()
  if (!frame) throw new Error("the globe has no frame")
  // The frame starts with an empty document, which the page with the globe then replaces.
  await expect(frame.locator("#globe")).toBeAttached()
  return {
    frame,
    pictures: () => frame.evaluate(() => window.paints.get("globe") ?? 0),
    /** The browser holds frames back by itself off screen, but a loop that goes on still has one. */
    waiting: () => frame.evaluate(() => window.waitingFrames.size),
  }
}

const setTabHidden = (page: Page | Frame, hidden: boolean) =>
  page.evaluate((value) => {
    Object.defineProperty(document, "hidden", { configurable: true, value })
    Object.defineProperty(document, "visibilityState", {
      configurable: true,
      value: value ? "hidden" : "visible",
    })
    document.dispatchEvent(new Event("visibilitychange"))
  }, hidden)

test.describe("motion on the landing page", () => {
  test.use({ viewport: PHONE })

  test.beforeEach(async ({ page }) => {
    test.slow()
    await countPaints(page)
  })

  test("paints only what can be seen, and goes on after coming back", async ({ page }) => {
    await page.goto("/")
    await expect.poll(() => paintedPlaces(page)).toEqual(["headerMark", "ring"])

    await goTo(page, "reviews")
    await expect.poll(() => paintedPlaces(page)).toEqual(["headerMark"])

    await goTo(page, "intro")
    await expect.poll(() => paintedPlaces(page)).toEqual(["headerMark", "ring"])
  })

  test("paints nothing in a hidden tab, and once per frame after many changes", async ({
    page,
  }) => {
    await page.goto("/")
    await expect.poll(() => paintedPlaces(page)).toEqual(["headerMark", "ring"])

    // The browser stops the frames of a hidden tab by itself. Here only the page's own code can.
    await setTabHidden(page, true)
    expect(await paintsInTenFrames(page)).toEqual({})

    for (let count = 0; count < 5; count += 1) {
      await setTabHidden(page, false)
      await goTo(page, "reviews")
      await setTabHidden(page, true)
      await goTo(page, "intro")
    }
    await setTabHidden(page, false)
    await expect.poll(() => paintedPlaces(page)).toEqual(["headerMark", "ring"])
    expect(await paintsInTenFrames(page)).toEqual({ headerMark: 10, ring: 10 })
  })

  test("builds the globe and the vortex once, when the reader gets near", async ({ page }) => {
    const globe = page.locator(".assembly-intro-globe-center iframe")
    const vortex = page.locator(".assembly-intro-vortex-layer canvas")
    await page.goto("/")
    await expect.poll(() => paintedPlaces(page)).toEqual(["headerMark", "ring"])
    await expect(globe).toHaveCount(0)
    await expect(vortex).toHaveCount(0)

    // Near: the scene starts 400 px below the screen, so its intro can't have started yet.
    await page.evaluate(() => {
      const scene = document.querySelector(".assembly-intro-frame") as Element
      const top = scene.getBoundingClientRect().top - window.innerHeight - 400
      scene.closest(".overflow-y-auto")?.scrollBy({ top, behavior: "instant" })
    })
    await expect(globe).toHaveCount(1)
    await expect(vortex).toHaveCount(1)

    // Both are there, but nothing is painted before it can be seen.
    const { frame, pictures, waiting } = await globeOf(page)
    await expect.poll(() => frame.evaluate(() => document.readyState)).toBe("complete")
    const painted = await page.evaluate(async () => {
      for (let count = 0; count < 10; count += 1) {
        await new Promise((resolve) => requestAnimationFrame(resolve))
      }
      return [...window.paints.keys()]
    })
    expect(painted.sort()).toEqual(["headerMark", "ring"])
    expect([await pictures(), await waiting()]).toEqual([0, 0])

    await goTo(page, "get-started")
    await expect(page.getByRole("button", { name: "Start an investigation" })).toBeVisible()
    await expect
      .poll(() => paintedPlaces(page))
      .toEqual(["footerMark", "headerMark", "vortex", "wordmark"])

    // The frame shows the globe without measuring the outline of a figure that is hidden in it.
    await expect.poll(pictures).toBeGreaterThan(0)
    expect(await frame.evaluate(() => window.outlineSteps)).toBe(0)

    await goTo(page, "intro")
    await expect.poll(() => paintedPlaces(page)).toEqual(["headerMark", "ring"])
    await expect(globe).toHaveCount(1)
    await expect(vortex).toHaveCount(1)
  })

  test("stops the loop of the globe off screen and in a hidden tab", async ({ page }) => {
    await page.goto("/")
    await expect.poll(() => paintedPlaces(page)).toEqual(["headerMark", "ring"])
    await goTo(page, "get-started")
    await expect(page.getByRole("button", { name: "Start an investigation" })).toBeVisible()
    const { frame, pictures, waiting } = await globeOf(page)
    await expect.poll(pictures).toBeGreaterThan(0)

    await goTo(page, "intro")
    await expect.poll(waiting).toBe(0)
    const before = await pictures()
    await goTo(page, "get-started")
    await expect.poll(pictures).toBeGreaterThan(before)

    await setTabHidden(frame, true)
    expect(await waiting()).toBe(0)
    await setTabHidden(frame, false)
    expect(await waiting()).toBe(1)
  })

  test("scrolls the control list only while it can be seen", async ({ page }) => {
    const list = page.getByRole("region", { name: "Interactive control items, drag to scroll" })
    const place = () => list.evaluate((element) => element.scrollTop)
    await page.goto("/")
    await expect.poll(() => paintedPlaces(page)).toEqual(["headerMark", "ring"])
    await paintsInTenFrames(page)
    expect(await place()).toBe(0)

    await goTo(page, "your-control")
    await expect.poll(place).toBeGreaterThan(0)
  })

  test("stands still with reduced motion, and everything can still be used", async ({ page }) => {
    await page.emulateMedia({ reducedMotion: "reduce" })
    await page.goto("/")
    // The button comes with the page's scripts. They also scroll a new page to the top.
    await expect(page.getByRole("button", { name: "Start an investigation" })).toBeVisible()
    await goTo(page, "get-started")
    expect(await paintsInTenFrames(page)).toEqual({})
    await expect(page.locator(".assembly-intro-globe-center iframe")).toHaveCount(0)
    await expect(page.locator(".assembly-intro-vortex-layer canvas")).toHaveCount(0)

    const list = page.getByRole("region", { name: "Interactive control items, drag to scroll" })
    await goTo(page, "your-control")
    await paintsInTenFrames(page)
    expect(await list.evaluate((element) => element.scrollTop)).toBe(0)
    await goTo(page, "get-started")

    await page.emulateMedia({ reducedMotion: "no-preference" })
    await expect
      .poll(() => paintedPlaces(page))
      .toEqual(expect.arrayContaining(["headerMark", "vortex"]))
  })

  test("keeps the ring inside its box on phones and desktop", async ({ page }) => {
    const layout = () =>
      page.evaluate(() => {
        const canvas = document.querySelector(".intro-orbit-canvas")?.getBoundingClientRect()
        const box = document.querySelector(".intro-orbit-box")?.getBoundingClientRect()
        const scroller = document
          .querySelector(".assembly-landing-page")
          ?.closest(".overflow-y-auto")
        if (!canvas || !box || !scroller) return null
        return {
          // The canvas uses whole pixels.
          fits: Math.abs(canvas.width - box.width) < 1 && Math.abs(canvas.height - box.height) < 1,
          sideways: scroller.scrollWidth - scroller.clientWidth,
        }
      })

    for (const size of [{ width: 1280, height: 800 }, PHONE]) {
      await page.setViewportSize(size)
      await page.goto("/")
      await expect.poll(layout).toEqual({ fits: true, sideways: 0 })
    }
    await page.setViewportSize({ width: PHONE.height, height: PHONE.width })
    await expect.poll(layout).toEqual({ fits: true, sideways: 0 })
  })
})
