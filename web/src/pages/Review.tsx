import { useCallback, useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { useReviewPending, useReviewStats, useConfirmReview, useRejectReview, useAssignReview, useBulkConfirmReviews, useBulkRejectReviews, useRevalidateMatches } from "../api/hooks.js";
import { api, type PendingReviewItem } from "../api/client.js";
import { Link, useSearchParams } from "react-router";
import { LocalPlayButton } from "../components/LocalPlayButton.js";

function formatDuration(ms: number | null | undefined) {
  if (!ms) return "—";
  const totalSec = Math.round(ms / 1000);
  const min = Math.floor(totalSec / 60);
  const sec = totalSec % 60;
  return `${min}:${String(sec).padStart(2, "0")}`;
}

function formatRelativeTime(ms: number) {
  const diff = Date.now() - ms;
  const minutes = Math.floor(diff / 60000);
  if (minutes < 1) return "just now";
  if (minutes < 60) return `${minutes}m ago`;
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return `${hours}h ago`;
  const days = Math.floor(hours / 24);
  return `${days}d ago`;
}

/** Simple normalized string similarity (bigram overlap / Dice coefficient). */
function stringSimilarity(a: string, b: string): number {
  if (!a && !b) return 1;
  if (!a || !b) return 0;
  const na = a.toLowerCase().replace(/[^\w\s]/g, "").trim();
  const nb = b.toLowerCase().replace(/[^\w\s]/g, "").trim();
  if (na === nb) return 1;
  if (na.length < 2 || nb.length < 2) return na === nb ? 1 : 0;
  const bigrams = (s: string) => {
    const set = new Map<string, number>();
    for (let i = 0; i < s.length - 1; i++) {
      const bg = s.slice(i, i + 2);
      set.set(bg, (set.get(bg) ?? 0) + 1);
    }
    return set;
  };
  const bg1 = bigrams(na);
  const bg2 = bigrams(nb);
  let overlap = 0;
  for (const [k, v] of bg1) overlap += Math.min(v, bg2.get(k) ?? 0);
  return (2 * overlap) / (na.length - 1 + nb.length - 1);
}

/** Duration similarity: 1.0 if identical, 0.0 if > 30s apart. */
function durationSimilarity(a: number | null | undefined, b: number | null | undefined): number {
  if (!a || !b) return 0;
  const diffSec = Math.abs(a - b) / 1000;
  if (diffSec <= 2) return 1;
  if (diffSec >= 30) return 0;
  return 1 - (diffSec - 2) / 28;
}

function SpotifyRemotePlayButton({ uri, size = 13 }: { uri: string | undefined; size?: number }) {
  const [state, setState] = useState<"idle" | "playing" | "error">("idle");
  const [errMsg, setErrMsg] = useState("");

  if (!uri) return null;

  const click = async () => {
    if (state === "playing") {
      api.spotifyPause().catch(() => {});
      setState("idle");
      return;
    }
    try {
      await api.spotifyPlay(uri);
      setState("playing");
    } catch (e) {
      setErrMsg(e instanceof Error ? e.message : String(e));
      setState("error");
      // Fallback: open the track in the Spotify app (old behavior)
      window.location.href = uri;
    }
  };

  return (
    <button
      onClick={click}
      title={state === "error" ? errMsg : state === "playing" ? "Pause on Spotify" : "Play on Spotify"}
      style={{
        width: size + 5,
        height: size + 5,
        borderRadius: "50%",
        border: "none",
        background: state === "error" ? "var(--warning)" : "#1db954",
        color: "#000",
        fontSize: size - 4,
        lineHeight: 1,
        padding: 0,
        display: "inline-flex",
        alignItems: "center",
        justifyContent: "center",
        cursor: "pointer",
        flexShrink: 0,
      }}
    >
      {state === "playing" ? "■" : "▶"}
    </button>
  );
}

function simColor(sim: number): string {
  if (sim >= 0.8) return "var(--accent)";     // green
  if (sim >= 0.4) return "var(--warning)";     // orange
  return "var(--danger)";                       // red
}

const cellStyle = (sim: number): React.CSSProperties => ({
  padding: "0.15rem 0.4rem",
  borderLeft: `3px solid ${simColor(sim)}`,
  fontSize: "0.85rem",
  overflow: "hidden",
  textOverflow: "ellipsis",
  whiteSpace: "nowrap",
});

const labelStyle: React.CSSProperties = {
  padding: "0.15rem 0.3rem",
  fontSize: "0.7rem",
  color: "var(--text-muted)",
  textTransform: "uppercase",
  letterSpacing: "0.05em",
  whiteSpace: "nowrap",
};

// One shared column layout: label | title | artist | album | duration | meta.
// The header strip and every card table use the same widths so columns align.
function ReviewColgroup() {
  return (
    <colgroup>
      <col style={{ width: 18 }} />
      <col style={{ width: "22%" }} />
      <col style={{ width: "17%" }} />
      <col style={{ width: "18%" }} />
      <col style={{ width: 54 }} />
      <col />
    </colgroup>
  );
}

const badgeEllipsis: React.CSSProperties = {
  fontSize: "0.7rem",
  maxWidth: 180,
  overflow: "hidden",
  textOverflow: "ellipsis",
  whiteSpace: "nowrap",
  display: "inline-block",
  verticalAlign: "bottom",
};

/** Parked instead of downloading: same-song-different-version heuristic (bg45). */
function isNearMiss(item: PendingReviewItem): boolean {
  return item.targetType !== "soulseek" && item.confidence === "low";
}

function breakdownTooltip(item: PendingReviewItem): string | undefined {
  const b = item.breakdown;
  if (!b) return undefined;
  return (
    `Matcher sub-scores at decision time: title ${(b.title * 100).toFixed(0)}% · ` +
    `artist ${(b.artist * 100).toFixed(0)}%${b.artistUnknown ? " (unknown)" : ""} · ` +
    `duration ${(b.duration * 100).toFixed(0)}%` +
    (b.album != null ? ` · album ${(b.album * 100).toFixed(0)}%` : "")
  );
}

function AudioBadge({ fingerprint }: { fingerprint: NonNullable<PendingReviewItem["fingerprint"]> }) {
  if (fingerprint.status === "contradicted") {
    const rec = fingerprint.recording;
    return (
      <span
        className="badge badge-red"
        style={badgeEllipsis}
        title={
          fingerprint.detail ??
          (rec ? `Audio identifies as "${rec.artist} - ${rec.title}"` : "Audio identifies as a different recording")
        }
      >
        audio ✗ {rec ? `${rec.artist} — ${rec.title}` : "different recording"}
      </span>
    );
  }
  if (fingerprint.status === "confirmed") {
    return (
      <span className="badge badge-green" style={{ fontSize: "0.7rem" }} title={fingerprint.detail ?? "Audio identifies as the same recording"}>
        audio ✓
      </span>
    );
  }
  if (fingerprint.status === "version") {
    return (
      <span className="badge badge-yellow" style={badgeEllipsis} title={fingerprint.detail ?? "Audio identifies as the same song in another version"}>
        audio ≈ other version
      </span>
    );
  }
  const rec = fingerprint.recording;
  if (rec) {
    // Ambiguous identification — close enough to name a recording, not close
    // enough to confirm or contradict. Naming it helps the human judge.
    return (
      <span
        className="badge badge-gray"
        style={badgeEllipsis}
        title={`${fingerprint.detail ?? "Ambiguous AcoustID identification"} — closest recording: "${rec.artist} - ${rec.title}". Judge by ear/metadata.`}
      >
        audio ~ {rec.artist} — {rec.title}
      </span>
    );
  }
  return (
    <span
      className="badge badge-gray"
      style={{ fontSize: "0.7rem" }}
      title="AcoustID had no confident identification for this file — judge by ear/metadata"
    >
      audio ?
    </span>
  );
}

function ReviewCard({ item }: { item: PendingReviewItem }) {
  const confirm = useConfirmReview();
  const reject = useRejectReview();
  const [assigning, setAssigning] = useState(false);
  const isPending = confirm.isPending || reject.isPending;

  const score = (item.score * 100).toFixed(0);
  const src = item.spotifyTrack;
  const tgt = item.lexiconTrack;

  const titleSim = stringSimilarity(src.title, tgt.title);
  const artistSim = stringSimilarity(src.artist, tgt.artist);
  const albumSim = stringSimilarity(src.album ?? "", tgt.album ?? "");
  const durSim = durationSimilarity(src.durationMs, tgt.durationMs);

  const metaCellStyle: React.CSSProperties = {
    padding: "0.15rem 0.4rem",
    borderLeft: "1px solid var(--border)",
    verticalAlign: "middle",
  };

  return (
    <div className="card" style={{ padding: "0.25rem 0.5rem", marginBottom: "0.35rem" }}>
      <table style={{ width: "100%", borderCollapse: "collapse", tableLayout: "fixed" }}>
        <ReviewColgroup />
        <tbody>
          <tr>
            <td style={labelStyle}>S</td>
            <td style={cellStyle(titleSim)} title={src.title}>
              <span style={{ display: "inline-flex", alignItems: "center", gap: "0.3rem", maxWidth: "100%" }}>
                <SpotifyRemotePlayButton uri={(src as { uri?: string }).uri} size={13} />
                {item.sourceTrackId ? (
                  <Link to={`/tracks/${item.sourceTrackId}`}>{src.title}</Link>
                ) : (
                  src.title
                )}
              </span>
            </td>
            <td style={cellStyle(artistSim)} title={src.artist}>{src.artist}</td>
            <td style={cellStyle(albumSim)} title={src.album ?? undefined}>{src.album ?? "—"}</td>
            <td style={cellStyle(durSim)}>{formatDuration(src.durationMs)}</td>
            <td style={metaCellStyle} rowSpan={2}>
              <div className="flex items-center gap-1" style={{ flexWrap: "wrap", rowGap: "0.15rem" }}>
                <span
                  className={`badge ${
                    item.confidence === "high" ? "badge-green" : item.confidence === "review" ? "badge-yellow" : "badge-red"
                  }`}
                  title={breakdownTooltip(item)}
                >
                  {score}%
                </span>
                {isNearMiss(item) && (
                  <span
                    className="badge badge-yellow"
                    style={{ fontSize: "0.7rem" }}
                    title="Parked instead of downloading: likely the same song under a different version or artist spelling. Reject to release it to the download pipeline."
                  >
                    near miss
                  </span>
                )}
                {item.targetType === "soulseek" && (
                  <span
                    className="badge badge-yellow"
                    style={{ fontSize: "0.7rem" }}
                    title={item.filePath ? `${item.note ?? "Flagged by library verify"} — ${item.filePath}` : item.note}
                  >
                    placed file
                  </span>
                )}
                {item.fingerprint && <AudioBadge fingerprint={item.fingerprint} />}
                <span className="badge badge-blue" style={badgeEllipsis} title={item.playlistName}>
                  {item.playlistName}
                </span>
                <span className="text-muted" style={{ fontSize: "0.7rem" }}>{formatRelativeTime(item.parkedAt)}</span>
              </div>
              <div className="flex gap-1" style={{ marginTop: "0.2rem", justifyContent: "flex-end" }}>
                {item.targetType !== "soulseek" && (
                  <button
                    onClick={() => setAssigning((v) => !v)}
                    disabled={isPending}
                    title="Link this Spotify track to a different Lexicon track"
                  >
                    {assigning ? "Cancel" : "Assign…"}
                  </button>
                )}
                <button
                  className="primary"
                  onClick={() => confirm.mutate(item.matchId)}
                  disabled={isPending}
                >
                  Confirm
                </button>
                <button
                  className="danger"
                  onClick={() => reject.mutate(item.matchId)}
                  disabled={isPending}
                  title="Reject match — record the false match and re-queue the track for download"
                >
                  Reject
                </button>
              </div>
            </td>
          </tr>
          <tr>
            <td style={labelStyle}>L</td>
            <td style={cellStyle(titleSim)} title={tgt.title}>
              <span style={{ display: "inline-flex", alignItems: "center", gap: "0.3rem", maxWidth: "100%" }}>
                <LocalPlayButton url={`/api/review/${item.matchId}/audio`} label={`${tgt.artist} — ${tgt.title}`} size={13} />
                {tgt.title}
              </span>
            </td>
            <td style={cellStyle(artistSim)} title={tgt.artist}>{tgt.artist}</td>
            <td style={cellStyle(albumSim)} title={tgt.album ?? undefined}>{tgt.album ?? "—"}</td>
            <td style={cellStyle(durSim)}>{formatDuration(tgt.durationMs)}</td>
          </tr>
        </tbody>
      </table>
      {assigning && <AssignPanel item={item} onDone={() => setAssigning(false)} />}
    </div>
  );
}

function AssignPanel({ item, onDone }: { item: PendingReviewItem; onDone: () => void }) {
  const [query, setQuery] = useState(`${item.spotifyTrack.artist} ${item.spotifyTrack.title}`);
  const assign = useAssignReview();
  const { data, isFetching } = useQuery({
    queryKey: ["lexicon-search", query],
    queryFn: () => api.searchLexicon(query),
    enabled: query.trim().length >= 2,
  });
  const tracks = data?.tracks ?? [];

  return (
    <div style={{ marginTop: "0.5rem", padding: "0.5rem", borderTop: "1px solid var(--border)" }}>
      <input
        type="text"
        value={query}
        onChange={(e) => setQuery(e.target.value)}
        placeholder="Search Lexicon by title or artist…"
        style={{ width: "100%", marginBottom: "0.4rem" }}
        autoFocus
      />
      {isFetching && <p className="text-muted text-sm">Searching…</p>}
      {!isFetching && query.trim().length >= 2 && tracks.length === 0 && (
        <p className="text-muted text-sm">No Lexicon tracks match “{query}”.</p>
      )}
      <div style={{ maxHeight: 200, overflowY: "auto" }}>
        {tracks.map((t) => (
          <div
            key={t.id}
            className="flex items-center gap-1"
            style={{ padding: "0.2rem 0.3rem", justifyContent: "space-between" }}
          >
            <span style={{ overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap", fontSize: "0.85rem" }}>
              {t.artist} — {t.title}
              {t.durationMs ? <span className="text-muted text-sm"> ({formatDuration(t.durationMs)})</span> : null}
            </span>
            <button
              className="primary"
              disabled={assign.isPending}
              onClick={() => assign.mutate({ id: item.matchId, track: t }, { onSuccess: onDone })}
            >
              Assign
            </button>
          </div>
        ))}
      </div>
    </div>
  );
}

type ReviewSortKey = "newest" | "oldest" | "score-asc" | "score-desc" | "audio";

function audioRank(item: PendingReviewItem): number {
  if (item.fingerprint?.status === "contradicted") return 0;
  if (item.fingerprint?.status === "version") return 1;
  if (item.fingerprint?.status === "inconclusive") return 2;
  if (item.fingerprint?.status === "confirmed") return 4;
  return 3;
}

const sortComparators: Record<ReviewSortKey, (a: PendingReviewItem, b: PendingReviewItem) => number> = {
  newest: (a, b) => b.parkedAt - a.parkedAt,
  oldest: (a, b) => a.parkedAt - b.parkedAt,
  "score-asc": (a, b) => a.score - b.score,
  "score-desc": (a, b) => b.score - a.score,
  audio: (a, b) => audioRank(a) - audioRank(b) || b.parkedAt - a.parkedAt,
};

export function Review() {
  const { data: pendingItems, isLoading } = useReviewPending();
  const { data: reviewStats } = useReviewStats();
  const bulkConfirm = useBulkConfirmReviews();
  const bulkReject = useBulkRejectReviews();
  const revalidate = useRevalidateMatches();

  // Persist search/sort/filter in URL params so state survives navigation
  const [params, setParams] = useSearchParams();
  const search = params.get("q") ?? "";
  const playlistFilter = params.get("playlist") ?? "";
  const typeFilter = params.get("type") ?? "";
  const audioFilter = params.get("audio") ?? "";
  const sortKey = (params.get("sort") ?? "newest") as ReviewSortKey;

  const setParam = useCallback((key: string, value: string, fallback: string) => {
    setParams((prev) => {
      const next = new URLSearchParams(prev);
      if (value === fallback) next.delete(key);
      else next.set(key, value);
      return next;
    }, { replace: true });
  }, [setParams]);

  if (isLoading) return <p className="text-muted">Loading pending matches...</p>;

  const items = pendingItems ?? [];
  const playlists = Array.from(new Set(items.map((i) => i.playlistName))).sort();

  const q = search.trim().toLowerCase();
  const visible = items
    .filter((i) => {
      if (q) {
        const haystack = [i.spotifyTrack.title, i.spotifyTrack.artist, i.lexiconTrack.title, i.lexiconTrack.artist];
        if (!haystack.some((s) => s?.toLowerCase().includes(q))) return false;
      }
      if (playlistFilter && i.playlistName !== playlistFilter) return false;
      if (typeFilter === "sync" && (i.targetType === "soulseek" || isNearMiss(i))) return false;
      if (typeFilter === "near-miss" && !isNearMiss(i)) return false;
      if (typeFilter === "placed" && i.targetType !== "soulseek") return false;
      if (
        ["confirmed", "version", "contradicted", "inconclusive"].includes(audioFilter) &&
        i.fingerprint?.status !== audioFilter
      )
        return false;
      if (audioFilter === "none" && i.fingerprint) return false;
      return true;
    })
    .sort(sortComparators[sortKey] ?? sortComparators.newest);

  const visibleIds = visible.map((i) => i.matchId);
  const anyPending = bulkConfirm.isPending || bulkReject.isPending;
  const filtered = visible.length !== items.length;

  return (
    <>
      <div className="flex items-center gap-1 text-sm text-muted" style={{ marginBottom: "0.5rem", flexWrap: "wrap" }}>
        {(reviewStats?.awaitingRematch ?? 0) > 0 && (
          <span>
            {reviewStats!.awaitingRematch} match(es) hidden — their Lexicon targets no longer exist and they await re-matching.
          </span>
        )}
        <button
          onClick={() => revalidate.mutate()}
          disabled={revalidate.isPending}
          title="Re-check every match against the live Lexicon library: stale confirmed matches re-open as pending, dead pending rows whose track already has a confirmed match are cleaned, and every pending match is re-scored against the current matcher — any that no longer qualify (e.g. after a threshold/config change) are auto-rejected and released to normal download search. Tracks left unmatched still need Re-scan on their playlist."
        >
          {revalidate.isPending ? "Revalidating…" : "Revalidate"}
        </button>
      </div>
      {revalidate.isSuccess && (
        <div className="text-sm" style={{ color: "var(--accent)", marginBottom: "0.5rem" }}>
          Revalidated against {revalidate.data.liveLexiconTracks} Lexicon tracks: {revalidate.data.invalidated} stale confirmed match(es) re-opened, {revalidate.data.cleaned} dead pending row(s) cleaned, {revalidate.data.rescoreRejected} of {revalidate.data.rescored} pending match(es) no longer qualified and were auto-rejected.
        </div>
      )}
      {revalidate.isError && (
        <div className="text-sm" style={{ color: "var(--danger)", marginBottom: "0.5rem" }}>
          Revalidate failed: {revalidate.error instanceof Error ? revalidate.error.message : String(revalidate.error)}
        </div>
      )}
      <div className="page-header">
        <h2>Review ({filtered ? `${visible.length} of ${items.length}` : items.length})</h2>
        {visible.length > 0 && (
          <div className="flex gap-1">
            <button
              className="primary"
              onClick={() => bulkConfirm.mutate(visibleIds)}
              disabled={anyPending}
              title={filtered ? "Confirms only the currently filtered matches" : undefined}
            >
              Confirm All ({visible.length})
            </button>
            <button
              className="danger"
              onClick={() => bulkReject.mutate(visibleIds)}
              disabled={anyPending}
              title={filtered ? "Rejects only the currently filtered matches" : undefined}
            >
              Reject All ({visible.length})
            </button>
          </div>
        )}
      </div>

      {items.length > 0 && (
        <div className="flex items-center gap-1" style={{ marginBottom: "0.5rem", flexWrap: "wrap" }}>
          <input
            type="text"
            value={search}
            onChange={(e) => setParam("q", e.target.value, "")}
            placeholder="Search title or artist…"
            style={{ width: 200 }}
          />
          <select value={playlistFilter} onChange={(e) => setParam("playlist", e.target.value, "")}>
            <option value="">All playlists</option>
            {playlists.map((p) => (
              <option key={p} value={p}>{p}</option>
            ))}
          </select>
          <select value={typeFilter} onChange={(e) => setParam("type", e.target.value, "")}>
            <option value="">All types</option>
            <option value="sync">Sync match</option>
            <option value="near-miss">Near miss</option>
            <option value="placed">Placed file</option>
          </select>
          <select value={audioFilter} onChange={(e) => setParam("audio", e.target.value, "")} title="Filter by audio fingerprint verdict">
            <option value="">Audio: any</option>
            <option value="confirmed">Audio: matched</option>
            <option value="version">Audio: other version</option>
            <option value="contradicted">Audio: unmatched</option>
            <option value="inconclusive">Audio: inconclusive</option>
            <option value="none">Audio: no fingerprint</option>
          </select>
          <select value={sortKey} onChange={(e) => setParam("sort", e.target.value, "newest")}>
            <option value="newest">Newest first</option>
            <option value="oldest">Oldest first</option>
            <option value="score-asc">Score: low → high</option>
            <option value="score-desc">Score: high → low</option>
            <option value="audio">Audio verdict first</option>
          </select>
        </div>
      )}

      {items.length === 0 ? (
        <div className="card">
          <p className="text-muted">No pending matches to review.</p>
        </div>
      ) : visible.length === 0 ? (
        <div className="card">
          <p className="text-muted">No pending matches match the current filters.</p>
        </div>
      ) : (
        <>
          <div style={{ padding: "0 calc(0.5rem + 1px)" }}>
            <table style={{ width: "100%", borderCollapse: "collapse", tableLayout: "fixed" }}>
              <ReviewColgroup />
              <thead>
                <tr>
                  <th style={labelStyle}></th>
                  <th style={{ ...labelStyle, textAlign: "left" }}>Title</th>
                  <th style={{ ...labelStyle, textAlign: "left" }}>Artist</th>
                  <th style={{ ...labelStyle, textAlign: "left" }}>Album</th>
                  <th style={{ ...labelStyle, textAlign: "left" }}>Dur.</th>
                  <th style={labelStyle}></th>
                </tr>
              </thead>
            </table>
          </div>
          {visible.map((item) => (
            <ReviewCard key={item.matchId} item={item} />
          ))}
        </>
      )}
    </>
  );
}
