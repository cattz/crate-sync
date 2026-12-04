/**
 * Which Lexicon playlist a crate-sync playlist is pushed into (bg93).
 *
 * The link is the Lexicon playlist id stored in `playlists.lexicon_playlist_id`.
 * Name lookup is only the fallback for playlists that are not linked yet, and
 * it refuses to guess: pushing replaces the target's tracks, so writing into
 * the wrong one of several same-named playlists destroys a hand-built set.
 *
 * Lexicon playlist ids are AUTOINCREMENT (never reused after a delete), so a
 * stale stored id can only miss, never hit a different playlist.
 */
import type { LexiconPlaylistNode } from "../types/lexicon.js";
import type { LexiconService } from "./lexicon-service.js";

/** Top-level Lexicon folder that holds Spotify mirrors. */
export const SPOTIFY_FOLDER_NAME = "Spotify";

const PLAYLIST_TYPE = "2";
const FOLDER_TYPE = "1";

/** The name match is already the push target of another crate-sync playlist. */
export class LexiconPlaylistTakenError extends Error {
  constructor(
    public readonly playlistName: string,
    public readonly lexiconPlaylistId: string,
    public readonly path: string,
  ) {
    super(
      `Lexicon playlist #${lexiconPlaylistId} (${path}) is already linked to another ` +
        `crate-sync playlist named "${playlistName}". Rename one of them on Spotify, or link ` +
        `this one explicitly: crate-sync lexicon link "${playlistName}" <lexicon-id>`,
    );
    this.name = "LexiconPlaylistTakenError";
  }
}

export class AmbiguousLexiconPlaylistError extends Error {
  constructor(
    public readonly playlistName: string,
    public readonly candidates: Array<{ id: string; path: string }>,
  ) {
    super(
      `${candidates.length} Lexicon playlists are named "${playlistName}" ` +
        `(${candidates.map((c) => `#${c.id} ${c.path}`).join("; ")}). ` +
        `Link one explicitly: crate-sync lexicon link "${playlistName}" <lexicon-id>`,
    );
    this.name = "AmbiguousLexiconPlaylistError";
  }
}

export type NameLookup =
  | { kind: "none" }
  | { kind: "one"; node: LexiconPlaylistNode }
  | { kind: "ambiguous"; candidates: LexiconPlaylistNode[] };

export function nodePath(node: LexiconPlaylistNode): string {
  return [...node.path, node.name].join(" / ");
}

/** The top-level Spotify folder, if there is exactly one. */
export function findSpotifyFolder(tree: LexiconPlaylistNode[]): LexiconPlaylistNode | null {
  const folders = tree.filter(
    (n) => n.type === FOLDER_TYPE && n.name === SPOTIFY_FOLDER_NAME && n.path.length === 0,
  );
  return folders.length === 1 ? folders[0] : null;
}

/**
 * Exact-name lookup among plain playlists (never folders or smartlists).
 * One match inside the top-level Spotify folder wins over matches elsewhere;
 * otherwise exactly one match anywhere; anything else is ambiguous.
 */
export function lookupByName(tree: LexiconPlaylistNode[], name: string): NameLookup {
  const matches = tree.filter((n) => n.type === PLAYLIST_TYPE && n.name === name);
  if (matches.length === 0) return { kind: "none" };
  const inSpotify = matches.filter((n) => n.path[0] === SPOTIFY_FOLDER_NAME);
  if (inSpotify.length === 1) return { kind: "one", node: inSpotify[0] };
  if (inSpotify.length > 1) return { kind: "ambiguous", candidates: inSpotify };
  if (matches.length === 1) return { kind: "one", node: matches[0] };
  return { kind: "ambiguous", candidates: matches };
}

export interface ResolveResult {
  lexiconPlaylistId: string;
  how: "stored" | "name" | "created";
  /** The previously stored id no longer pointed at a plain playlist. */
  staleIdCleared: boolean;
  /** Only for "created": false when the playlist could not be moved into the Spotify folder. */
  inSpotifyFolder?: boolean;
}

type LexiconPort = Pick<LexiconService, "getPlaylist" | "getPlaylistTree" | "createPlaylist">;

/**
 * Resolve (and, if needed, create) the Lexicon playlist to push into.
 * Throws AmbiguousLexiconPlaylistError instead of picking between
 * same-named playlists. The caller persists `lexiconPlaylistId`.
 */
export async function resolveLexiconPlaylist(
  lexicon: LexiconPort,
  playlist: { name: string; lexiconPlaylistId: string | null },
  /** Lexicon ids already linked to *other* crate-sync playlists. */
  linkedElsewhere: ReadonlySet<string> = new Set(),
): Promise<ResolveResult> {
  let staleIdCleared = false;

  if (playlist.lexiconPlaylistId) {
    const linked = await lexicon.getPlaylist(playlist.lexiconPlaylistId);
    // Older Lexicon builds may omit `type` on GET /playlist; absent means plain.
    if (linked && (linked.type === undefined || linked.type === PLAYLIST_TYPE)) {
      return { lexiconPlaylistId: linked.id, how: "stored", staleIdCleared: false };
    }
    staleIdCleared = true;
  }

  const tree = await lexicon.getPlaylistTree();
  const found = lookupByName(tree, playlist.name);
  if (found.kind === "ambiguous") {
    throw new AmbiguousLexiconPlaylistError(
      playlist.name,
      found.candidates.map((n) => ({ id: n.id, path: nodePath(n) })),
    );
  }
  if (found.kind === "one") {
    if (linkedElsewhere.has(found.node.id)) {
      throw new LexiconPlaylistTakenError(playlist.name, found.node.id, nodePath(found.node));
    }
    return { lexiconPlaylistId: found.node.id, how: "name", staleIdCleared };
  }

  const folder = findSpotifyFolder(tree);
  const created = await lexicon.createPlaylist(playlist.name, folder?.id);
  return {
    lexiconPlaylistId: created.id,
    how: "created",
    staleIdCleared,
    inSpotifyFolder: folder != null && created.movedToParent === true,
  };
}

/**
 * Resolve the push target for a crate-sync playlist and persist the link.
 * Errors (ambiguous / taken) leave the stored link untouched.
 */
export async function resolveAndLink(
  lexicon: LexiconPort,
  links: {
    setLexiconPlaylistId(playlistId: string, lexiconPlaylistId: string | null): void;
    lexiconIdsLinkedElsewhere(playlistId: string): Set<string>;
  },
  playlist: { id: string; name: string; lexiconPlaylistId: string | null },
): Promise<ResolveResult> {
  const result = await resolveLexiconPlaylist(lexicon, playlist, links.lexiconIdsLinkedElsewhere(playlist.id));
  if (result.lexiconPlaylistId !== playlist.lexiconPlaylistId) {
    links.setLexiconPlaylistId(playlist.id, result.lexiconPlaylistId);
  }
  return result;
}

export interface BackfillPlan {
  link: Array<{ playlistId: string; name: string; lexiconPlaylistId: string; path: string }>;
  ambiguous: Array<{ playlistId: string; name: string; candidates: Array<{ id: string; path: string }> }>;
  /** Unlinked playlists with no same-named Lexicon playlist (nothing to do). */
  unmatched: number;
}

/**
 * Plan the one-off backfill: link every unlinked playlist whose name matches
 * exactly one Lexicon playlist (same rule as push). Pure — writes nothing.
 */
export function planBackfill(
  playlists: Array<{ id: string; name: string; lexiconPlaylistId: string | null }>,
  tree: LexiconPlaylistNode[],
): BackfillPlan {
  const plan: BackfillPlan = { link: [], ambiguous: [], unmatched: 0 };
  const alreadyLinked = new Set(playlists.map((p) => p.lexiconPlaylistId).filter((id): id is string => !!id));
  // Several crate-sync playlists can share a name (e.g. two "DJP/26/Indie/DF"):
  // they must not all be linked to the one Lexicon playlist.
  const claims = new Map<string, Array<{ id: string; name: string; node: LexiconPlaylistNode }>>();
  for (const p of playlists) {
    if (p.lexiconPlaylistId) continue;
    const found = lookupByName(tree, p.name);
    if (found.kind === "one") {
      const list = claims.get(found.node.id) ?? [];
      list.push({ id: p.id, name: p.name, node: found.node });
      claims.set(found.node.id, list);
    } else if (found.kind === "ambiguous") {
      plan.ambiguous.push({
        playlistId: p.id,
        name: p.name,
        candidates: found.candidates.map((n) => ({ id: n.id, path: nodePath(n) })),
      });
    } else {
      plan.unmatched++;
    }
  }
  for (const [lexiconId, claimants] of claims) {
    const node = claimants[0].node;
    if (claimants.length === 1 && !alreadyLinked.has(lexiconId)) {
      const c = claimants[0];
      plan.link.push({ playlistId: c.id, name: c.name, lexiconPlaylistId: lexiconId, path: nodePath(node) });
    } else {
      for (const c of claimants) {
        plan.ambiguous.push({ playlistId: c.id, name: c.name, candidates: [{ id: lexiconId, path: nodePath(node) }] });
      }
    }
  }
  return plan;
}
