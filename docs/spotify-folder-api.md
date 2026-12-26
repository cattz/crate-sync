# Spotify Folder API — Community Research

> Research date: April 2026

Spotify's official Web API does **not** expose playlist folders. Feature requests ([#38](https://github.com/spotify/web-api/issues/38), [#93](https://github.com/spotify/web-api/issues/93)) were closed as "wontfix" in 2018 and the repo archived in 2020.

This document summarizes community reverse-engineering efforts.

## The Rootlist Data Model

Folders are paired markers in a flat ordered list (the "rootlist"):

```
spotify:playlist:ABC123
spotify:start-group:FOLDER_HEX_ID:URL-encoded-folder-name
spotify:playlist:DEF456
spotify:playlist:GHI789
spotify:end-group:FOLDER_HEX_ID
spotify:playlist:JKL012
```

Mutations use a **delta-based operation system** (protobuf `Op` messages):

| Kind | Value | Description |
|------|-------|-------------|
| ADD  | 2     | Insert items at an index |
| REM  | 3     | Remove items |
| MOV  | 4     | Move items to another position |
| UPDATE_ITEM_ATTRIBUTES | 5 | Update item metadata |
| UPDATE_LIST_ATTRIBUTES | 6 | Update list metadata |

Each operation carries checksums for conflict detection.

The best available documentation of this model lives in **librespot's protobuf definitions**: `playlist4ops.proto`, `playlist4changes.proto`, `playlist4content.proto`, `playlist4meta.proto`.

## Key Endpoint

```
POST https://spclient.wg.spotify.com/playlist/v2/user/{username}/rootlist/changes
```

Other known endpoints:

| Endpoint | Protocol | Purpose |
|----------|----------|---------|
| `spclient.wg.spotify.com/playlist/v2/user/{username}/rootlist/changes` | HTTPS (POST) | Write: create folders, move playlists, reorder |
| `hm://playlist/v2/user/{username}/rootlist` | Mercury/Hermes | Read/subscribe to rootlist (librespot) |
| `sp://core-playlist/v1/rootlist` | Cosmos (internal) | Read rootlist from within desktop client (Spicetify) |

## Authentication

### sp_dc Cookie + Token Exchange (BROKEN as of March 2025)

Was the standard approach: extract `sp_dc` cookie from web player, exchange at `https://open.spotify.com/get_access_token`. Spotify added TOTP-based protection — see [librespot#1475](https://github.com/librespot-org/librespot/issues/1475). Returns "Invalid TOTP" or "Unauthorized request" now.

### Selenium / Browser Automation

Use headless Chrome to automate login and capture tokens from network traffic. Heavier but more resilient to endpoint changes. Used by spotify-folder-tools.

### Spicetify (Desktop Client Hooks)

`Spicetify.CosmosAsync` automatically injects session credentials. Only works within the desktop client process.

### librespot Native Authentication

Uses Spotify's native client authentication (Mercury/Hermes protocol). Requires stored credentials or interactive login.

## Community Projects

### Reading Folders

#### mikez/spotify-folders (Python) — Read-Only Local Cache Parser

- **URL**: https://github.com/mikez/spotify-folders
- **Approach**: Extracts folder hierarchy from the **local Spotify desktop client cache** (LevelDB + Snappy compression). No API calls.
- **Cache paths**:
  - macOS: `~/Library/Application Support/Spotify/PersistentCache/Users`
  - Windows: `%LOCALAPPDATA%\Spotify\Users`
  - Linux: `~/.cache/spotify/Users`
- **Status**: Working. Had a breaking change Nov 2023 (Spotify changed cache format), was fixed.
- **Limitation**: Requires Spotify desktop app installed locally. Read-only.

#### Spicetify (TypeScript/JavaScript)

- **URL**: https://spicetify.app / https://github.com/spicetify/cli
- **Key APIs**:
  - `Spicetify.Platform.RootlistAPI.getContents()` — full rootlist including folders
  - `Spicetify.CosmosAsync.get("sp://core-playlist/v1/rootlist")` — direct Cosmos endpoint
- **Limitation**: Only works within the Spotify desktop client (injected via Spicetify).
- **Notable extensions**: [Collapsing-Library](https://github.com/Alpacinator/Collapsing-Library), [imaged-folders](https://github.com/SunsetTechuila/imaged-folders), [folder-random-play](https://github.com/jtrain/spicetify-folder-random-play).

### Writing Folders

#### skylatian/spotify-folder-tools (Python)

- **URL**: https://github.com/skylatian/spotify-folder-tools
- **Blog**: https://skylerasher.com/spotify-folder-tools/
- **Approach**: Selenium (headless Chrome) for auth + `spclient.wg.spotify.com` for mutations.
- **Status**: Working as of Dec 2024. Untested against March 2025 auth changes.
- **Payload example**: `"kind": 4` (move), `"mov"` object with items to relocate, `addAfterItem` for destination.

### Protocol-Level (Full Client Reimplementation)

#### librespot (Rust)

- **URL**: https://github.com/librespot-org/librespot (~5k stars)
- **Rootlist endpoint**: `hm://playlist/v2/user/{username}/rootlist`
- **Status**: Actively maintained. Tracks protobuf divergence in [Discussion #734](https://github.com/librespot-org/librespot/discussions/734).

#### go-librespot (Go)

- **URL**: https://github.com/devgianlu/go-librespot
- **Status**: Active development. Successor to librespot-java.

### Other / Experimental

| Project | Language | Notes |
|---------|----------|-------|
| [BlueG15/Fusify](https://github.com/BlueG15/Fusify) | TypeScript | "Scrapes Spotify internal API". Last pushed Aug 2025. |
| [TheMoonThatRises/InternalSpotifyAPI](https://github.com/TheMoonThatRises/InternalSpotifyAPI) | Swift | Cookie-based auth. Very early stage, macOS only. |
| [iTaysonLab/jetispot](https://github.com/iTaysonLab/jetispot) | Kotlin | Unofficial Android client with rootlist support. Archived. |

## Stability Assessment

| Project | Risk | Notes |
|---------|------|-------|
| mikez/spotify-folders | Medium | Tied to desktop client cache format (broke once in Nov 2023) |
| Spicetify ecosystem | Medium | Tied to desktop client updates, but fast community response |
| spotify-folder-tools | High | Selenium dependency + auth endpoint changes |
| librespot | Medium | Ongoing protobuf divergence, but actively maintained |
| Others | Very High | Minimal code, no community |

## Practical Options for crate-sync

1. **Read-only from local cache** (mikez/spotify-folders approach) — lightest, no auth headaches, requires desktop app installed.
2. **Selenium-based auth + spclient API** (spotify-folder-tools approach) — full read/write, heavy ChromeDriver dependency.
3. **Embed librespot** — most robust long-term, significant integration effort (Rust FFI or Go library).

## References

- [Spotify Web API Issue #38 — Retrieve Folders](https://github.com/spotify/web-api/issues/38)
- [Spotify Web API Issue #93 — Create Playlist in Folder](https://github.com/spotify/web-api/issues/93)
- [Spotify Community: Expose folders in the API](https://community.spotify.com/t5/Spotify-for-Developers/Feature-Proposal-Expose-folders-in-the-api/td-p/5523025)
- [librespot Issue #1475 — get_access_token broken](https://github.com/librespot-org/librespot/issues/1475)
- [librespot Discussion #734 — protobuf updates](https://github.com/librespot-org/librespot/discussions/734)
- [spotify-folder-tools blog post](https://skylerasher.com/spotify-folder-tools/)
