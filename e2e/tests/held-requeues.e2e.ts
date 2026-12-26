import { test, expect } from "@playwright/test";

// Lost downloads the reconcile sweep held (bg91): shown on the Dashboard,
// listed per playlist on the Wishlist page, re-queued only when chosen.

test("a held re-queue is surfaced and released by hand", async ({ page }) => {
  await page.goto("/");
  await page.getByRole("link", { name: "decide on the Wishlist page" }).click();
  await expect(page).toHaveURL(/\/wishlist/);

  await expect(page.getByRole("heading", { name: /Held re-queues/ })).toBeVisible();
  await expect(page.getByText("2 more lost their file but are still listed in Lexicon")).toBeVisible();
  const row = page.getByRole("row", { name: /Gone Crate/ });
  await expect(row).toContainText("Folder missing");
  await expect(row).toContainText("DJ Epsilon - Held Song.flac");
  await expect(page.getByRole("row", { name: /Held Song.*DJ Epsilon/ })).toHaveCount(0);

  await row.getByRole("checkbox").check();
  await page.getByRole("button", { name: "Re-queue Selected (1 files)" }).click();

  await expect(page.getByText("1 re-queued — the list updates after the wishlist run")).toBeVisible();
  await expect(page.getByRole("row", { name: /Held Song.*DJ Epsilon/ })).toBeVisible(); // now wishlisted
});
