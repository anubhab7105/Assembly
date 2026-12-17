import assert from "node:assert/strict"
import { readFile } from "node:fs/promises"
import { test } from "node:test"
import { JSDOM } from "jsdom"

// This is the production origin confirmed in issue #172. Keep the expectation
// independent of the application config so a preview origin cannot pass.
const origin = "https://getassembly.vercel.app"
const repository = "https://github.com/anubhab7105/Assembly"
const publicPaths = ["/", "/get-started", "/science", "/contributors", "/privacy", "/terms", "/cookies"]
const output = new URL("../out/", import.meta.url)

function readExport(file) {
  return readFile(new URL(file, output), "utf8")
}

test("exported public pages use their own canonical and Open Graph URLs", async () => {
  for (const pathname of publicPaths) {
    const file = pathname === "/" ? "index.html" : `${pathname.slice(1)}.html`
    const dom = new JSDOM(await readExport(file))
    try {
      const { document } = dom.window
      const url = origin + pathname
      const canonicals = [...document.querySelectorAll('link[rel="canonical"]')]
      const openGraphUrls = [...document.querySelectorAll('meta[property="og:url"]')]
      // Next can omit the trailing slash on the absolute homepage URL.
      assert.deepEqual(canonicals.map((element) => new URL(element.getAttribute("href")).href), [url], pathname)
      assert.deepEqual(openGraphUrls.map((element) => new URL(element.getAttribute("content")).href), [url], pathname)

      if (pathname === "/") {
        const schemas = [...document.querySelectorAll('script[type="application/ld+json"]')]
          .map((element) => JSON.parse(element.textContent))
        const website = schemas.find((schema) => schema["@type"] === "WebSite")
        assert.equal(website?.url, url)
      }
    } finally {
      dom.window.close()
    }
  }
})

test("the exported sitemap and robots file agree on the production site", async () => {
  const dom = new JSDOM(await readExport("sitemap.xml"), { contentType: "application/xml" })
  try {
    const locations = [...dom.window.document.querySelectorAll("loc")].map((node) => node.textContent)
    assert.deepEqual(locations.sort(), publicPaths.map((pathname) => origin + pathname).sort())
  } finally {
    dom.window.close()
  }

  const robots = await readExport("robots.txt")
  assert.deepEqual(robots.trim().split(/\r?\n/).filter((line) => /^Sitemap:/i.test(line)), [
    `Sitemap: ${origin}/sitemap.xml`,
  ])
})

test("llms.txt points to public documentation and local setup", async () => {
  const text = await readExport("llms.txt")
  const links = [...text.matchAll(/\]\(([^)]+)\)/g)].map(([, destination]) => new URL(destination, origin).href)
  for (const required of [origin + "/", origin + "/get-started", repository, repository + "#quick-start"]) {
    assert.ok(links.includes(required), required)
  }
  for (const link of links) {
    const url = new URL(link)
    if (url.origin === origin) {
      assert.ok(publicPaths.includes(url.pathname), link)
    } else {
      assert.ok(link === repository || link.startsWith(repository + "#"), link)
    }
  }
})
