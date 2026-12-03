import { test, expect } from "@playwright/test";

test.describe("informational cookie notice", () => {
  test("dismisses the notice and persists a dismiss-only value", async ({ page }) => {
    await page.goto("/");
    const notice = page.getByRole("region", { name: "Cookie notice" });
    await expect(notice).toBeVisible();
    await expect(notice.getByRole("button", { name: "Dismiss" })).toBeVisible();
    await expect(notice.getByRole("button", { name: "Accept" })).toHaveCount(0);
    await expect(notice.getByRole("button", { name: "Reject" })).toHaveCount(0);

    await notice.getByRole("button", { name: "Dismiss" }).click();
    await expect(notice).toHaveCount(0);
    await expect.poll(() =>
      page.evaluate(() => localStorage.getItem("assembly:cookie-choice")),
    ).toBe("dismissed");
  });

  for (const legacyChoice of ["accepted", "rejected"] as const) {
    test(`continues to honor the legacy ${legacyChoice} value after reload`, async ({ page }) => {
      await page.addInitScript((choice) => {
        localStorage.setItem("assembly:cookie-choice", choice);
      }, legacyChoice);
      await page.goto("/");
      await expect(page.getByRole("region", { name: "Cookie notice" })).toHaveCount(0);

      await page.reload();
      await expect(page.getByRole("region", { name: "Cookie notice" })).toHaveCount(0);
      await expect.poll(() =>
        page.evaluate(() => localStorage.getItem("assembly:cookie-choice")),
      ).toBe(legacyChoice);
    });
  }
});
