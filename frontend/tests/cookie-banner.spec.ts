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

  test("continues to honor previously stored accepted and rejected values", async ({ page }) => {
    await page.addInitScript(() => {
      localStorage.setItem("assembly:cookie-choice", "accepted");
    });
    await page.goto("/");
    await expect(page.getByRole("region", { name: "Cookie notice" })).toHaveCount(0);

    await page.evaluate(() => localStorage.setItem("assembly:cookie-choice", "rejected"));
    await page.reload();
    await expect(page.getByRole("region", { name: "Cookie notice" })).toHaveCount(0);
  });
});
