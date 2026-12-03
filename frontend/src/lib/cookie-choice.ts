export const COOKIE_CHOICE_KEY = "assembly:cookie-choice";
export const COOKIE_CHOICE_DISMISSED = "dismissed";

export function shouldShowCookieBanner(storedChoice: string | null): boolean {
  // Existing accepted/rejected strings remain valid dismissals for compatibility.
  return !storedChoice;
}

export function persistCookieBannerDismissal(
  storage: Pick<Storage, "setItem">,
): void {
  storage.setItem(COOKIE_CHOICE_KEY, COOKIE_CHOICE_DISMISSED);
}
