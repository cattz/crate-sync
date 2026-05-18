#!/usr/bin/env bash
# Backup the critical, irreplaceable local state for crate-sync.
#
# Output: <out>/crate-sync-YYYYMMDD-HHMMSS.tar.gz
#
# Options:
#   --with-downloads   Also include slskd/data/downloads + incomplete (large)
#   --out DIR          Output directory (default: ~/Backups/crate-sync)
#   -h, --help         Show this help
#
# The SQLite DB is copied via `sqlite3 .backup`, which is safe to run while
# the API is live — WAL contents are merged in automatically, so .db-wal
# and .db-shm are not copied separately.

set -euo pipefail

REPO_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
OUT_DIR="${HOME}/Backups/crate-sync"
INCLUDE_DOWNLOADS=0

while [[ $# -gt 0 ]]; do
  case "$1" in
    --with-downloads) INCLUDE_DOWNLOADS=1; shift ;;
    --out) OUT_DIR="$2"; shift 2 ;;
    -h|--help) sed -n '2,15p' "$0" | sed 's/^# \{0,1\}//'; exit 0 ;;
    *) echo "unknown option: $1" >&2; exit 1 ;;
  esac
done

command -v sqlite3 >/dev/null || { echo "sqlite3 not found in PATH" >&2; exit 1; }

TS="$(date +%Y%m%d-%H%M%S)"
NAME="crate-sync-${TS}"
STAGE="$(mktemp -d -t crate-sync-backup-XXXXXX)"
trap 'rm -rf "$STAGE"' EXIT

mkdir -p "$OUT_DIR" "$STAGE/$NAME/data" "$STAGE/$NAME/config" "$STAGE/$NAME/slskd"

echo "==> SQLite DB (online .backup)"
sqlite3 "$REPO_ROOT/data/crate-sync.db" ".backup '$STAGE/$NAME/data/crate-sync.db'"

echo "==> User config"
for f in config.json spotify-tokens.json; do
  src="$HOME/.config/crate-sync/$f"
  [[ -f "$src" ]] && cp "$src" "$STAGE/$NAME/config/"
done

echo "==> slskd config"
[[ -f "$REPO_ROOT/slskd/data/slskd.yml" ]] && cp "$REPO_ROOT/slskd/data/slskd.yml" "$STAGE/$NAME/slskd/"

if [[ "$INCLUDE_DOWNLOADS" == "1" ]]; then
  echo "==> slskd downloads + incomplete (large)"
  [[ -d "$REPO_ROOT/slskd/data/downloads" ]]  && cp -R "$REPO_ROOT/slskd/data/downloads"  "$STAGE/$NAME/slskd/downloads"
  [[ -d "$REPO_ROOT/slskd/data/incomplete" ]] && cp -R "$REPO_ROOT/slskd/data/incomplete" "$STAGE/$NAME/slskd/incomplete"
fi

{
  echo "crate-sync backup"
  echo "created:   $(date -u +"%Y-%m-%dT%H:%M:%SZ")"
  echo "host:      $(hostname)"
  echo "repo:      $REPO_ROOT"
  echo "git-head:  $(git -C "$REPO_ROOT" rev-parse --short HEAD 2>/dev/null || echo unknown)"
  echo "downloads: $([[ $INCLUDE_DOWNLOADS == 1 ]] && echo included || echo skipped)"
} > "$STAGE/$NAME/MANIFEST.txt"

ARCHIVE="$OUT_DIR/${NAME}.tar.gz"
echo "==> Archive: $ARCHIVE"
tar -czf "$ARCHIVE" -C "$STAGE" "$NAME"

echo "Done: $ARCHIVE ($(du -h "$ARCHIVE" | cut -f1))"
