import assert from "node:assert/strict"
import { readFile } from "node:fs/promises"
import { test } from "node:test"
import { JSDOM } from "jsdom"

// This is the production origin confirmed in issue #172. Keep the expectation
// independent of the application config so a preview origin cannot pass.
const origin = "https://getassembly.vercel.app"
const repository = "https://github.com/anubhab7105/Assembly"
const publicPaths = ["/", "/get-started", "/science", "/contributors", "/recognition", "/privacy", "/terms", "/cookies"]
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

const socialImage = `${origin}/social-preview.png`

async function openPage(pathname) {
  const file = pathname === "/" ? "index.html" : `${pathname.slice(1)}.html`
  return new JSDOM(await readExport(file))
}

function metaValues(document, key) {
  return [...document.querySelectorAll(`meta[name="${key}"], meta[property="${key}"]`)]
    .map((element) => element.getAttribute("content"))
}

test("exported public pages share the social image and use their own Twitter copy", async () => {
  for (const pathname of publicPaths) {
    const dom = await openPage(pathname)
    try {
      const meta = (key) => metaValues(dom.window.document, key)
      assert.deepEqual(meta("og:image"), [socialImage], `${pathname} og:image`)
      assert.deepEqual(meta("twitter:image"), [socialImage], `${pathname} twitter:image`)
      assert.deepEqual(meta("og:image:width"), ["1200"], `${pathname} og:image:width`)
      assert.deepEqual(meta("og:image:height"), ["630"], `${pathname} og:image:height`)
      assert.ok(meta("og:image:alt")[0]?.trim(), `${pathname} og:image:alt`)
      assert.deepEqual(meta("twitter:card"), ["summary_large_image"], `${pathname} twitter:card`)
      assert.equal(meta("og:title").length, 1, `${pathname} og:title`)
      assert.equal(meta("og:description").length, 1, `${pathname} og:description`)
      assert.deepEqual(meta("twitter:title"), meta("og:title"), `${pathname} twitter:title`)
      assert.deepEqual(meta("twitter:description"), meta("og:description"), `${pathname} twitter:description`)
      assert.deepEqual(meta("keywords"), [], `${pathname} keywords`)
    } finally {
      dom.window.close()
    }
  }
})

test("the exported social image is a 1200x630 PNG", async () => {
  const png = await readFile(new URL("social-preview.png", output))
  assert.equal(png.subarray(0, 8).toString("hex"), "89504e470d0a1a0a")
  assert.equal(png.toString("latin1", 12, 16), "IHDR")
  assert.equal(png.readUInt32BE(16), 1200)
  assert.equal(png.readUInt32BE(20), 630)
})

test("the homepage describes the product concisely and without overpromising", async () => {
  const dom = await openPage("/")
  try {
    const { document } = dom.window
    const [description = ""] = metaValues(document, "description")
    assert.ok(description.length > 0 && description.length <= 160, `description length ${description.length}`)
    for (const term of [/local-first/i, /BYOK/, /\bagents\b/i]) {
      assert.match(description, term)
    }
    const copy = [
      document.title,
      ...["description", "og:title", "og:description", "twitter:title", "twitter:description"]
        .flatMap((key) => metaValues(document, key)),
    ]
    for (const text of copy) {
      assert.doesNotMatch(text, /cited answer/i)
    }
  } finally {
    dom.window.close()
  }
})

test("the homepage has one descriptive H1 with separated text", async () => {
  const dom = await openPage("/")
  try {
    const headings = [...dom.window.document.querySelectorAll("h1")]
    assert.equal(headings.length, 1)
    const text = headings[0].textContent.replace(/\s+/g, " ").trim()
    assert.equal(text, "Local-First Multi-Agent AI Workspace: Let intelligence challenge itself.")
  } finally {
    dom.window.close()
  }
})

test("the homepage links to the repository and has accurate footer labels", async () => {
  const dom = await openPage("/")
  try {
    const { document } = dom.window
    const links = [...document.querySelectorAll("a[href]")].filter((link) => link.getAttribute("href") === repository)
    assert.ok(links.some((link) => link.textContent.trim()), "visible repository link")
    const footer = document.querySelector("footer")
    assert.ok(footer, "footer")
    for (const [label, href] of [["Intro animation", "/#get-started"], ["Browser Key Storage", "/privacy"]]) {
      const matches = [...footer.querySelectorAll("a")].filter((link) => link.textContent.trim() === label)
      assert.deepEqual(matches.map((link) => link.getAttribute("href")), [href], label)
    }
    assert.doesNotMatch(footer.textContent, /Brand orbs orbit|Local Key Vault/)
  } finally {
    dom.window.close()
  }
})
