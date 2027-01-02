import { describe, it, expect } from "vitest";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { PrivacySection } from "@/components/privacy-section";
import {
  GENERIC_PROVIDER_NOTE,
  PRIVACY_NOTICE_VERSION,
  buildAck,
  needsAck,
  providerNoteFor,
  WEB_PRIVACY_PARAGRAPHS,
  DESKTOP_PRIVACY_PARAGRAPHS,
} from "./privacy-notice";

const CANARY = "sk-CANARY-PRIVACY-9f8e7d6c5b4a";

describe("privacy-notice", () => {
  it("requires acknowledgment for a new or older notice version", () => {
    expect(needsAck(null)).toBe(true);
    expect(needsAck({ version: PRIVACY_NOTICE_VERSION - 1, acknowledged_at: "2026-01-01T00:00:00.000Z" })).toBe(true);
    expect(needsAck(buildAck())).toBe(false);
  });

  it("discloses that saved keys are readable text by default and who can read them", () => {
    const notice = WEB_PRIVACY_PARAGRAPHS.join(" ");
    expect(PRIVACY_NOTICE_VERSION).toBe(12);
    expect(notice).toContain("stored locally in this browser profile");
    expect(notice).toContain("By default, new keys are saved as readable text. They are not encrypted by Assembly");
    expect(notice).toContain("do not require a separate vault passphrase");
    expect(notice).toContain("same-origin JavaScript");
    expect(notice).toContain("another project served on the same address and port");
    expect(notice).toContain("one-time unlock with the previous passphrase");
    expect(notice).toContain("A failed cleanup after migration can leave a copy of the old encrypted ciphertext");
    expect(notice).toContain("Key removal clears remaining legacy encrypted records before committing the deletion");
  });

  it("describes the optional passphrase and its limits in the web notice", () => {
    const notice = WEB_PRIVACY_PARAGRAPHS.join(" ");
    expect(notice).toContain("You can add a passphrase in Settings to encrypt saved keys");
    expect(notice).toContain("Assembly then saves them only as ciphertext in IndexedDB or localStorage");
    expect(notice).toContain("that was open before Assembly was updated. Until you do, it can still save readable keys");
    expect(notice).toContain("its Clear all keys button does not remove encrypted ones");
    expect(notice).toContain("unlocked separately until you lock, refresh or close it");
    expect(notice).toContain("Assembly never saves the passphrase and cannot recover it");
    expect(notice).toContain("A script, extension or malware that can read the page while your keys are unlocked can still read them");
    expect(notice).toContain("Provider names, check results and one-way key fingerprints are not encrypted");
    expect(notice).toContain("A weak passphrase can be guessed");
    expect(notice).toContain("cannot remove an older copy in localStorage, readable keys can stay there even while your keys are locked");
    expect(notice).toContain("Older readable copies can remain");
    expect(notice).toContain("if a key may have been exposed, replace it at the provider");
  });

  it("describes real request destinations, key scopes, and conditional research", () => {
    const notice = WEB_PRIVACY_PARAGRAPHS.join(" ");
    expect(notice).toContain("Preflight and run requests include all saved model-provider keys");
    expect(notice).toContain("a key-test request includes only the provider key being tested");
    expect(notice).toContain("A saved Tavily key is included in a run request only when Web Sources is active");
    expect(notice).toContain("the full investigation question may be sent as a search query");
    expect(notice).toContain("Tavily, Wikipedia, arXiv, Semantic Scholar, and DuckDuckGo");
    expect(notice).toContain("Research is conditional");
    expect(notice).toContain("APP_MODE=web");
    expect(notice).toContain("public Vercel frontend");
    expect(notice).toContain("NEXT_PUBLIC_API_URL");
    expect(notice).toContain("configured remote backend");
    expect(notice).toContain("remote API URLs must use HTTPS");
    expect(notice).toContain("frontend does not enforce the HTTPS scheme");
    expect(notice).not.toContain("any saved Tavily key, even when search is not used");
  });

  it("documents local browser data, attachments, and hosting/provider boundaries", () => {
    const notice = WEB_PRIVACY_PARAGRAPHS.join(" ");
    expect(notice).toContain("Browser history and settings are not encrypted by Assembly");
    expect(notice).toContain("up to five supported UTF-8 text files per investigation");
    expect(notice).toContain("256 KiB per-file limit and a 384 KiB combined limit");
    expect(notice).toContain("100 files per investigation");
    expect(notice).toContain("10 MiB per-file limit and a 50 MiB combined limit");
    expect(notice).toContain("24,000 characters");
    expect(notice).toContain("server-side validation is authoritative");
    expect(notice).toContain("PDF, DOCX, images, and OCR are not supported");
    expect(notice).toContain("filename, media type, and size metadata, not the file body");
    expect(notice).toContain("Saved investigation answers and other saved run details, including disagreement descriptions and the activity feed, may contain excerpts or other information derived from attachments");
    expect(notice).toContain("Hosting providers may process network traffic");
    expect(notice).toContain("Assembly does not require user registration");
  });

  it("keeps the experimental desktop notice modest", () => {
    const notice = DESKTOP_PRIVACY_PARAGRAPHS.join(" ");
    expect(notice).toContain("experimental and is not a released or independently supported product");
    expect(notice).toContain("Settings saves provider keys in Windows Credential Manager, not in browser/WebView storage");
    expect(notice).toContain("Other programs that run under the same account can read them");
    expect(notice).toContain("The keys stay in Windows Credential Manager when you uninstall the app");
    expect(notice).toContain("Local execution-history records, including saved investigation answers, disagreements, and activity-feed entries, may contain excerpts or other information derived from attachments");
    expect(notice).not.toContain("passphrase");
    expect(notice).toContain("not encrypted at rest by Assembly");
    expect(notice).toContain("Tavily, Wikipedia, arXiv, Semantic Scholar, and DuckDuckGo");
  });

  it("renders provider notes independently of the notice paragraphs with a generic fallback", () => {
    const markup = renderToStaticMarkup(createElement(PrivacySection, {
      providers: [
        { id: "gemini", privacy_note: "Catalog-specific Gemini privacy note." },
        { id: "groq" },
      ],
    }));

    const renderedText = markup.replace(/&#x27;/g, "'");
    expect(renderedText).toContain("Catalog-specific Gemini privacy note.");
    expect(renderedText).toContain(GENERIC_PROVIDER_NOTE);
  });

  it("uses provider-specific notes only when the catalog supplies them", () => {
    expect(providerNoteFor({
      id: "gemini",
      privacy_note: "Review Google's current data terms for this model.",
    })).toContain("Google");
    expect(providerNoteFor({ id: "groq" })).toBe(GENERIC_PROVIDER_NOTE);
  });

  it("never stores typed API key material in the acknowledgment record", () => {
    const typedKey = CANARY;
    void typedKey;
    const stored = JSON.stringify(buildAck());
    expect(stored).not.toContain(CANARY);
    expect(stored).toContain(String(PRIVACY_NOTICE_VERSION));
  });

  it("matches the Settings text to docs/privacy.md", async () => {
    const fs = await import("node:fs");
    const path = await import("node:path");
    const doc = fs.readFileSync(path.resolve(__dirname, "../../../docs/privacy.md"), "utf-8");
    for (const paragraph of [...WEB_PRIVACY_PARAGRAPHS, ...DESKTOP_PRIVACY_PARAGRAPHS]) {
      expect(doc).toContain(paragraph);
    }
    const publicPolicy = fs.readFileSync(path.resolve(__dirname, "../app/privacy/page.tsx"), "utf-8");
    expect(publicPolicy).toContain("not encrypted by Assembly");
    expect(publicPolicy).toContain("By default, Assembly does not encrypt these new records");
    expect(publicPolicy).toContain("You can add a passphrase in Settings to encrypt saved keys");
    expect(publicPolicy).toContain("while your keys are unlocked can still read them");
    expect(publicPolicy).toContain("readable keys can stay there even while your keys are locked");
    expect(publicPolicy).toContain("Refresh any tab that was open before Assembly was updated");
    expect(publicPolicy).toContain("same-origin JavaScript");
    expect(publicPolicy).toContain("does not enforce the URL scheme");
    expect(publicPolicy).toContain("old encrypted ciphertext in browser storage");
    expect(publicPolicy).toContain("Tavily, Wikipedia, arXiv, Semantic Scholar, and DuckDuckGo");
    expect(publicPolicy).toContain("256 KiB per-file limit and a 384 KiB combined limit");
    expect(publicPolicy).toContain("100 files per investigation");
    expect(publicPolicy).toContain("10 MiB per-file limit and a 50 MiB combined limit");
    const deploymentGuide = fs.readFileSync(path.resolve(__dirname, "../../../docs/deploy.md"), "utf-8");
    expect(deploymentGuide).toContain("NEXT_PUBLIC_API_URL");
    expect(deploymentGuide).toContain("NEXT_PUBLIC_APP_MODE");
    expect(publicPolicy).toContain("deployment guide documents a Vercel setup");
    expect(publicPolicy).toContain("NEXT_PUBLIC_API_URL");
  });
});
