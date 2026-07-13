import { test, expect } from "@playwright/test";

// Real-backend review flow: seeded pending matches are decided through the UI
// and disappear from the queue. Ordering matters — each test consumes its own
// seeded card, and the seed only rebuilds per suite run.

test("confirming a review removes its card", async ({ page }) => {
  await page.goto("/review");

  const card = page.locator(".card", { hasText: "Confirm Me Song" });
  await expect(card).toBeVisible();

  await card.getByRole("button", { name: "Confirm", exact: true }).click();
  await expect(card).toHaveCount(0);

  // Survives a reload — the decision landed in the DB, not just local state
  await page.reload();
  await expect(page.locator(".card", { hasText: "Reject Me Song" })).toBeVisible();
  await expect(page.locator(".card", { hasText: "Confirm Me Song" })).toHaveCount(0);
});

test("rejecting a review removes its card", async ({ page }) => {
  await page.goto("/review");

  const card = page.locator(".card", { hasText: "Reject Me Song" });
  await expect(card).toBeVisible();

  await card.getByRole("button", { name: "Reject", exact: true }).click();
  await expect(card).toHaveCount(0);

  await page.reload();
  await expect(page.locator(".card", { hasText: "Reject Me Song" })).toHaveCount(0);
});
