export interface SpotifyPlaylist {
  id: string;
  name: string;
  description?: string;
  snapshotId: string;
  trackCount: number;
  uri: string;
  ownerId: string;
  ownerName: string;
}

export interface SpotifyTrack {
  id: string;
  title: string;
  artist: string;
  artists: string[];
  album: string;
  durationMs: number;
  isrc?: string;
  uri: string;
  isLocal?: boolean;
  /** When it was added to the playlist (epoch ms). Null: Spotify has no date. Unset: not read from a playlist. */
  addedAt?: number | null;
}
