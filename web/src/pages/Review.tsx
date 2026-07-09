import { useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { useReviewPending, useConfirmReview, useRejectReview, useAssignReview, useBulkConfirmReviews, useBulkRejectReviews } from "../api/hooks.js";
import { api, type PendingReviewItem } from "../api/client.js";
import { Link } from "react-router";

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

// Single shared player: starting one candidate stops the previous one
let currentAudio: HTMLAudioElement | null = null;
let currentStop: (() => void) | null = null;

function LocalPlayButton({ url, size = 13 }: { url: string; size?: number }) {
  const [playing, setPlaying] = useState(false);
  const [failed, setFailed] = useState(false);

  const stop = () => {
    if (currentAudio) {
      currentAudio.pause();
      currentAudio = null;
    }
    currentStop?.();
    currentStop = null;
  };

  const toggle = () => {
    if (playing) {
      stop();
      setPlaying(false);
      return;
    }
    stop();
    const audio = new Audio(url);
    audio.onended = () => setPlaying(false);
    audio.onerror = () => {
      setFailed(true);
      setPlaying(false);
    };
    audio.play().catch(() => setFailed(true));
    currentAudio = audio;
    currentStop = () => setPlaying(false);
    setPlaying(true);
  };

  if (failed) {
    return (
      <span className="text-muted" title="Audio file not available" style={{ fontSize: size }}>
        ✕
      </span>
    );
  }

  return (
    <button
      onClick={toggle}
      title={playing ? "Stop" : "Play local file"}
      style={{
        width: size + 5,
        height: size + 5,
        borderRadius: "50%",
        border: "1px solid var(--border)",
        background: playing ? "var(--accent)" : "var(--bg-card)",
        color: playing ? "#000" : "var(--text)",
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
      {playing ? "■" : "▶"}
    </button>
  );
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
  padding: "0.2rem 0.5rem",
  borderLeft: `3px solid ${simColor(sim)}`,
  fontSize: "0.85rem",
});

const labelStyle: React.CSSProperties = {
  padding: "0.2rem 0.5rem",
  fontSize: "0.75rem",
  color: "var(--text-muted)",
  textTransform: "uppercase",
  letterSpacing: "0.05em",
  whiteSpace: "nowrap",
  width: 60,
};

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

  return (
    <div className="card" style={{ padding: "0.5rem 0.75rem" }}>
      <table style={{ width: "100%", borderCollapse: "collapse", tableLayout: "fixed" }}>
        <colgroup>
          <col style={{ width: 20 }} />
          <col style={{ width: "30%" }} />
          <col style={{ width: "25%" }} />
          <col style={{ width: "30%" }} />
          <col style={{ width: 60 }} />
        </colgroup>
        <thead>
          <tr>
            <th style={{ ...labelStyle }}></th>
            <th style={{ ...labelStyle, textAlign: "left" }}>Title</th>
            <th style={{ ...labelStyle, textAlign: "left" }}>Artist</th>
            <th style={{ ...labelStyle, textAlign: "left" }}>Album</th>
            <th style={{ ...labelStyle, textAlign: "left" }}>Dur.</th>
          </tr>
        </thead>
        <tbody>
          <tr>
            <td style={labelStyle}>S</td>
            <td style={cellStyle(titleSim)}>
              <span style={{ display: "inline-flex", alignItems: "center", gap: "0.3rem" }}>
                <SpotifyRemotePlayButton uri={(src as { uri?: string }).uri} size={13} />
                {item.sourceTrackId ? (
                  <Link to={`/tracks/${item.sourceTrackId}`}>{src.title}</Link>
                ) : (
                  src.title
                )}
              </span>
            </td>
            <td style={cellStyle(artistSim)}>{src.artist}</td>
            <td style={cellStyle(albumSim)}>{src.album ?? "—"}</td>
            <td style={cellStyle(durSim)}>{formatDuration(src.durationMs)}</td>
          </tr>
          <tr>
            <td style={labelStyle}>L</td>
            <td style={cellStyle(titleSim)}>
              <span style={{ display: "inline-flex", alignItems: "center", gap: "0.3rem" }}>
                <LocalPlayButton url={`/api/review/${item.matchId}/audio`} size={13} />
                {tgt.title}
              </span>
            </td>
            <td style={cellStyle(artistSim)}>{tgt.artist}</td>
            <td style={cellStyle(albumSim)}>{tgt.album ?? "—"}</td>
            <td style={cellStyle(durSim)}>{formatDuration(tgt.durationMs)}</td>
          </tr>
        </tbody>
      </table>
      <div className="flex items-center gap-1" style={{ marginTop: "0.35rem" }}>
        <span
          className={`badge ${
            item.confidence === "high" ? "badge-green" : item.confidence === "review" ? "badge-yellow" : "badge-red"
          }`}
        >
          {score}%
        </span>
        <span className="badge badge-gray">{item.method}</span>
        {item.targetType !== "soulseek" && item.confidence === "low" && (
          <span
            className="badge badge-yellow"
            style={{ fontSize: "0.7rem" }}
            title="Parked instead of downloading: likely the same song under a different version or artist spelling. Reject to release it to the download pipeline."
          >
            near miss
          </span>
        )}
        {item.breakdown && item.confidence !== "high" && (
          <span className="text-muted text-sm" title="Matcher sub-scores at decision time">
            {`matcher: title ${(item.breakdown.title * 100).toFixed(0)}% · artist ${(item.breakdown.artist * 100).toFixed(0)}%${item.breakdown.artistUnknown ? " (unknown)" : ""} · duration ${(item.breakdown.duration * 100).toFixed(0)}%${item.breakdown.album != null ? ` · album ${(item.breakdown.album * 100).toFixed(0)}%` : ""}`}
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
        {item.fingerprint && (
          <span
            className={`badge ${item.fingerprint.status === "contradicted" ? "badge-red" : "badge-gray"}`}
            style={{ fontSize: "0.7rem" }}
            title={
              item.fingerprint.status === "contradicted"
                ? (item.fingerprint.detail ??
                    (item.fingerprint.recording
                      ? `Audio identifies as "${item.fingerprint.recording.artist} - ${item.fingerprint.recording.title}"`
                      : "Audio identifies as a different recording"))
                : "AcoustID had no confident identification for this file — judge by ear/metadata"
            }
          >
            {item.fingerprint.status === "contradicted"
              ? `audio: ${item.fingerprint.recording ? `${item.fingerprint.recording.artist} — ${item.fingerprint.recording.title}` : "different recording"}`
              : "audio: inconclusive"}
          </span>
        )}
        <span className="text-muted text-sm">{formatRelativeTime(item.parkedAt)}</span>
        <span className="badge badge-blue" style={{ fontSize: "0.7rem" }}>{item.playlistName}</span>
        <div style={{ marginLeft: "auto" }} className="flex gap-1">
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
          >
            Reject & Download
          </button>
        </div>
      </div>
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

export function Review() {
  const { data: pendingItems, isLoading } = useReviewPending();
  const { data: reviewStats } = useQuery({ queryKey: ["reviewStats"], queryFn: api.getReviewStats });
  const bulkConfirm = useBulkConfirmReviews();
  const bulkReject = useBulkRejectReviews();

  if (isLoading) return <p className="text-muted">Loading pending matches...</p>;

  const items = pendingItems ?? [];
  const allIds = items.map((i) => i.matchId);
  const anyPending = bulkConfirm.isPending || bulkReject.isPending;

  return (
    <>
      {(reviewStats?.awaitingRematch ?? 0) > 0 && (
        <div className="text-sm text-muted" style={{ marginBottom: "0.5rem" }}>
          {reviewStats!.awaitingRematch} match(es) hidden — their Lexicon targets no longer exist and they await re-matching.
          Use Re-scan on the affected playlists (or POST /api/matches/revalidate) to resolve them.
        </div>
      )}
      <div className="page-header">
        <h2>Review ({items.length})</h2>
        {items.length > 0 && (
          <div className="flex gap-1">
            <button
              className="primary"
              onClick={() => bulkConfirm.mutate(allIds)}
              disabled={anyPending}
            >
              Confirm All
            </button>
            <button
              className="danger"
              onClick={() => bulkReject.mutate(allIds)}
              disabled={anyPending}
            >
              Reject All
            </button>
          </div>
        )}
      </div>

      {items.length === 0 ? (
        <div className="card">
          <p className="text-muted">No pending matches to review.</p>
        </div>
      ) : (
        items.map((item) => (
          <ReviewCard key={item.matchId} item={item} />
        ))
      )}
    </>
  );
}
