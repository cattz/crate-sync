// The Playlists list keeps its search, filters and sort in the URL (q, sort,
// dir, owner, source, tag). The "← Playlists" link and the post-delete
// redirect on a playlist page go back to the list as it was last shown (8tar).
// The sidebar link stays a clean /playlists on purpose.

const KEY = "crate-sync:playlists-query";

export function rememberPlaylistsQuery(query: string): void {
  try {
    sessionStorage.setItem(KEY, query);
  } catch {
    // Storage blocked: back links just open the plain list
  }
}

export function playlistsListHref(): string {
  let query = "";
  try {
    query = sessionStorage.getItem(KEY) ?? "";
  } catch {
    // Storage blocked: fall back to the plain list
  }
  return query ? `/playlists?${query}` : "/playlists";
}
