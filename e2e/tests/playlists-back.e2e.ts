import { test, expect } from "@playwright/test";

// Going back from a playlist to the list keeps its search, filters and sort
// (8tar). The sidebar link still opens a clean list.

const LIST_QUERY = "/playlists?q=E2E&owner=all&sort=trackCount&dir=desc";

test("← Playlists returns to the list with its search and filters", async ({ page }) => {
  await page.goto(LIST_QUERY);
  await expect(page.getByPlaceholder("Search (/regex/ supported)...")).toHaveValue("E2E");

  await page.getByRole("link", { name: "E2E Crate" }).click();
  await expect(page).toHaveURL(/\/playlists\/e2e-playlist-1/);

  await page.getByRole("link", { name: "← Playlists" }).click();

  await expect(page).toHaveURL(/\/playlists\?/);
  const url = new URL(page.url());
  expect(url.searchParams.get("q")).toBe("E2E");
  expect(url.searchParams.get("owner")).toBe("all");
  expect(url.searchParams.get("sort")).toBe("trackCount");
  expect(url.searchParams.get("dir")).toBe("desc");
  await expect(page.getByPlaceholder("Search (/regex/ supported)...")).toHaveValue("E2E");
});

test("a search typed on the list survives the round trip", async ({ page }) => {
  await page.goto("/playlists");
  await page.getByPlaceholder("Search (/regex/ supported)...").fill("Crate");

  await page.getByRole("link", { name: "E2E Crate" }).click();
  await page.getByRole("link", { name: "← Playlists" }).click();

  await expect(page.getByPlaceholder("Search (/regex/ supported)...")).toHaveValue("Crate");
});

test("the sidebar Playlists link still opens a clean list", async ({ page }) => {
  await page.goto(LIST_QUERY);
  await page.getByRole("link", { name: "E2E Crate" }).click();

  await page.locator(".sidebar nav").getByRole("link", { name: "Playlists", exact: true }).click();

  await expect(page).toHaveURL(/\/playlists$/);
  await expect(page.getByPlaceholder("Search (/regex/ supported)...")).toHaveValue("");
});
