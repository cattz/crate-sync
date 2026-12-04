export interface LexiconTrack {
  id: string;
  filePath: string;
  title: string;
  artist: string;
  album?: string;
  durationMs?: number;
  tags?: string[];
}

export interface LexiconTagConfig {
  categoryName: string;
  color: string;
}

export interface LexiconTagCategory {
  id: string;
  label: string;
  color?: string;
}

export interface LexiconTag {
  id: string;
  categoryId: string;
  label: string;
}

export interface LexiconPlaylist {
  id: string;
  name: string;
  trackIds: string[];
  /** "1" = folder, "2" = playlist, "3" = smartlist (absent on old fixtures). */
  type?: string;
  parentId?: string | null;
}

/** A node of the Lexicon playlist tree, flattened, with its folder path. */
export interface LexiconPlaylistNode {
  id: string;
  name: string;
  type: string;
  parentId: string | null;
  /** Names of the ancestor folders, root-most first (excluding ROOT). */
  path: string[];
}
