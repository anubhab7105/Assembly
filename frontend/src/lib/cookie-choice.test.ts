import { describe, expect, it } from "vitest";
import {
  COOKIE_CHOICE_DISMISSED,
  COOKIE_CHOICE_KEY,
  persistCookieBannerDismissal,
  shouldShowCookieBanner,
} from "./cookie-choice";

describe("informational cookie notice", () => {
  it("shows until a stored choice exists", () => {
    expect(shouldShowCookieBanner(null)).toBe(true);
    expect(shouldShowCookieBanner("")).toBe(true);
  });

  it("continues to honor legacy accepted and rejected values", () => {
    expect(shouldShowCookieBanner("accepted")).toBe(false);
    expect(shouldShowCookieBanner("rejected")).toBe(false);
  });

  it("stores a single dismissal value", () => {
    const values = new Map<string, string>();
    persistCookieBannerDismissal({
      setItem: (key, value) => values.set(key, value),
    });
    expect(values.get(COOKIE_CHOICE_KEY)).toBe(COOKIE_CHOICE_DISMISSED);
    expect(shouldShowCookieBanner(values.get(COOKIE_CHOICE_KEY) ?? null)).toBe(false);
  });
});
