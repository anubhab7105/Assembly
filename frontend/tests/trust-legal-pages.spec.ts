import { test, expect } from "@playwright/test";

const legalPages = [
  { path: "/privacy", heading: "Privacy Policy" },
  { path: "/terms", heading: "Terms of Use" },
  { path: "/cookies", heading: "Cookie Policy" },
] as const;

test.describe("Trust & Legal pages without a cookie notice", () => {
  test("does not display a cookie notice on the hosted introduction", async ({ page }) => {
    await page.goto("/");
    await expect(page.getByRole("region", { name: /Cookie notice/i })).toHaveCount(0);

    const trustAndLegal = page.locator(".assembly-rich-footer");
    await expect(trustAndLegal.getByRole("link", { name: "Privacy Policy" })).toBeVisible();
    await expect(trustAndLegal.getByRole("link", { name: "Terms of Service" })).toBeVisible();
    await expect(trustAndLegal.getByRole("link", { name: "Cookie Policy" })).toBeVisible();
  });

  for (const legalPage of legalPages) {
    test(\`keeps the \${legalPage.heading} page available\`, async ({ page }) => {
      await page.goto(legalPage.path);
      await expect(page.getByRole("heading", { name: legalPage.heading, exact: true })).toBeVisible();
      await expect(page.getByRole("region", { name: /Cookie notice/i })).toHaveCount(0);
    });
  }
});
