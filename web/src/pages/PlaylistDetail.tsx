import { useState, useEffect, useCallback, useMemo, useRef } from "react";
import { useMutation } from "@tanstack/react-query";
import { useParams, Link, useNavigate, useSearchParams } from "react-router";
import { usePlaylist, usePlaylistTracks, usePlaylists, useStartSync, useRenamePlaylist, useDeletePlaylist, usePushPlaylist, usePullPlaylist, useUpdatePlaylistMeta, useCreateLexiconPlaylist, useRepairPlaylist, useCreateRepaired, useAcceptRepair } from "../api/hooks.js";
import { api, type TrackStatus, type RepairReport, type RepairedPlaylist } from "../api/client.js";
import { SpotifyPlayButton } from "../components/SpotifyPlayButton.js";
import { LocalPlayButton } from "../components/LocalPlayButton.js";
import { playlistsListHref } from "../hooks/playlistsListQuery.js";

function formatDuration(ms: number) {
  const min = Math.floor(ms / 60000);
  const sec = Math.floor((ms % 60000) / 1000);
  return `${min}:${sec.toString().padStart(2, "0")}`;
}

function formatTotalDuration(ms: number, count: number) {
  const hours = Math.floor(ms / 3600000);
  const mins = Math.floor((ms % 3600000) / 60000);
  const parts: string[] = [];
  if (hours > 0) parts.push(`${hours}h`);
  parts.push(`${mins}m`);
  return `${parts.join(" ")} across ${count} tracks`;
}

type TrackSortKey = "position" | "title" | "artist" | "album" | "durationMs" | "trackStatus";
type SortDir = "asc" | "desc";

const statusConfig: Record<TrackStatus, { label: string; className: string }> = {
  in_lexicon: { label: "In Lexicon", className: "badge badge-green" },
  pending_review: { label: "Review", className: "badge badge-yellow" },
  downloading: { label: "Downloading", className: "badge badge-blue" },
  downloaded: { label: "Downloaded", className: "badge badge-gray" },
  download_failed: { label: "Failed", className: "badge badge-red" },
  search_failed: { label: "Not Found", className: "badge badge-red" },
  wishlisted: { label: "Wishlisted", className: "badge badge-yellow" },
  not_matched: { label: "", className: "" },
};

const statusSortOrder: Record<TrackStatus, number> = {
  download_failed: 0,
  search_failed: 1,
  pending_review: 2,
  downloading: 3,
  downloaded: 4,
  wishlisted: 5,
  not_matched: 6,
  in_lexicon: 7,
};

function StatusBadge({ status }: { status?: TrackStatus }) {
  if (!status || status === "not_matched") {
    return <span className="text-muted">—</span>;
  }
  const cfg = statusConfig[status];
  return <span className={cfg.className}>{cfg.label}</span>;
}

type SyncBadgeState = "idle" | "syncing" | "done" | "error";

export function PlaylistDetail() {
  const { id } = useParams<{ id: string }>();
  const { data: playlist, isLoading: playlistLoading } = usePlaylist(id!);
  const { data: tracks, isLoading: tracksLoading } = usePlaylistTracks(id!);
  const startSync = useStartSync();

  const navigate = useNavigate();
  const rename = useRenamePlaylist();
  const del = useDeletePlaylist();
  const push = usePushPlaylist();
  const pull = usePullPlaylist();
  const createLexicon = useCreateLexiconPlaylist();
  const rescan = useMutation({ mutationFn: (pid: string) => api.rescanPlaylist(pid) });
  const updateMeta = useUpdatePlaylistMeta();
  const { data: allPlaylists } = usePlaylists();

  const [syncId, setSyncId] = useState<string | null>(null);
  const [syncPhase, setSyncPhase] = useState<string | null>(null);
  const [syncBadge, setSyncBadge] = useState<SyncBadgeState>("idle");
  const badgeTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  const repair = useRepairPlaylist();
  const acceptRepairMut = useAcceptRepair();
  const [repairReport, setRepairReport] = useState<RepairReport | null>(null);
  const [repairOpen, setRepairOpen] = useState(false);
  const createRepairedMut = useCreateRepaired();
  const [acceptedReview, setAcceptedReview] = useState<Set<string>>(new Set());
  const [repairedPlaylist, setRepairedPlaylist] = useState<RepairedPlaylist | null>(null);
  // keepNotFound removed — spotify:local: URIs can't be added to Spotify playlists

  const [renameOpen, setRenameOpen] = useState(false);
  const [deleteOpen, setDeleteOpen] = useState(false);
  const [newName, setNewName] = useState("");
  // Persist search/sort/filter in URL params so state survives navigation
  const [params, setParams] = useSearchParams();
  const trackSearch = params.get("q") ?? "";
  const trackSortKey = (params.get("sort") ?? "position") as TrackSortKey;
  const trackSortDir = (params.get("dir") ?? "asc") as SortDir;
  const statusFilter = params.get("status") ?? "";

  const setParam = useCallback((key: string, value: string, fallback: string) => {
    setParams((prev) => {
      const next = new URLSearchParams(prev);
      if (value === fallback) next.delete(key);
      else next.set(key, value);
      return next;
    }, { replace: true });
  }, [setParams]);

  const setTrackSearch = useCallback((v: string) => setParam("q", v, ""), [setParam]);
  const setTrackSortKey = useCallback((v: TrackSortKey) => setParam("sort", v, "position"), [setParam]);
  const setTrackSortDir = useCallback((v: SortDir) => setParam("dir", v, "asc"), [setParam]);
  const setStatusFilter = useCallback((v: string) => setParam("status", v, ""), [setParam]);
  const [notesValue, setNotesValue] = useState<string | null>(null);
  const [tagInput, setTagInput] = useState("");
  const [showTagSuggestions, setShowTagSuggestions] = useState(false);

  // SSE listener — only track current phase for the badge
  useEffect(() => {
    if (!syncId) return;

    const es = api.syncEvents(syncId);
    let closed = false;

    const handler = (type: string) => (e: MessageEvent) => {
      if (closed) return;
      const data = JSON.parse(e.data);

      if (type === "phase") {
        setSyncPhase(data.phase);
        setSyncBadge("syncing");
      }
      if (type === "sync-complete") {
        setSyncPhase("done");
        setSyncBadge("done");
        // Fade the badge back to idle after 5 seconds
        if (badgeTimerRef.current) clearTimeout(badgeTimerRef.current);
        badgeTimerRef.current = setTimeout(() => setSyncBadge("idle"), 5000);
        closed = true;
        es.close();
      }
      if (type === "error") {
        setSyncPhase("done");
        setSyncBadge("error");
        closed = true;
        es.close();
      }
    };

    for (const evt of ["phase", "match-complete", "download-progress", "sync-complete", "error"]) {
      es.addEventListener(evt, handler(evt));
    }

    return () => {
      closed = true;
      es.close();
      if (badgeTimerRef.current) clearTimeout(badgeTimerRef.current);
    };
  }, [syncId]);

  const handleStartSync = useCallback(async () => {
    if (!id) return;
    setSyncPhase(null);
    setSyncBadge("syncing");
    const result = await startSync.mutateAsync(id);
    setSyncId(result.syncId);
  }, [id, startSync]);

  function handleTrackSort(key: TrackSortKey) {
    setParams((prev) => {
      const next = new URLSearchParams(prev);
      if (key === trackSortKey) {
        const newDir = trackSortDir === "asc" ? "desc" : "asc";
        if (newDir === "asc") next.delete("dir"); else next.set("dir", newDir);
      } else {
        if (key === "position") next.delete("sort"); else next.set("sort", key);
        next.delete("dir");
      }
      return next;
    }, { replace: true });
  }

  const STATUS_ORDER: Record<string, number> = {
    in_lexicon: 1,
    downloaded: 2,
    downloading: 3,
    pending_review: 4,
    download_failed: 5,
    search_failed: 6,
    wishlisted: 7,
    not_matched: 8,
  };

  const filteredTracks = useMemo(() => {
    if (!tracks) return [];
    let list = tracks;

    if (trackSearch) {
      const q = trackSearch.toLowerCase();
      list = list.filter(
        (t) => t.title.toLowerCase().includes(q) || t.artist.toLowerCase().includes(q),
      );
    }

    if (statusFilter) {
      if (statusFilter === "local") {
        list = list.filter((t) => t.spotifyUri?.startsWith("spotify:local:"));
      } else {
        list = list.filter((t) => t.trackStatus === statusFilter);
      }
    }

    return [...list].sort((a, b) => {
      let cmp = 0;
      if (trackSortKey === "position") {
        cmp = (a.position ?? 0) - (b.position ?? 0);
      } else if (trackSortKey === "title") {
        cmp = a.title.localeCompare(b.title);
      } else if (trackSortKey === "artist") {
        cmp = a.artist.localeCompare(b.artist);
      } else if (trackSortKey === "album") {
        cmp = (a.album ?? "").localeCompare(b.album ?? "");
      } else if (trackSortKey === "trackStatus") {
        cmp = (STATUS_ORDER[a.trackStatus] ?? 9) - (STATUS_ORDER[b.trackStatus] ?? 9);
      } else {
        cmp = a.durationMs - b.durationMs;
      }
      return trackSortDir === "asc" ? cmp : -cmp;
    });
  }, [tracks, trackSearch, statusFilter, trackSortKey, trackSortDir]);

  const totalDurationMs = useMemo(
    () => (tracks ?? []).reduce((sum, t) => sum + t.durationMs, 0),
    [tracks],
  );

  // Tag helpers
  const currentTags: string[] = useMemo(() => {
    if (!playlist?.tags) return [];
    try { return JSON.parse(playlist.tags); } catch { return []; }
  }, [playlist?.tags]);

  const allExistingTags = useMemo(() => {
    if (!allPlaylists) return [];
    const tagSet = new Set<string>();
    for (const p of allPlaylists) {
      if (p.tags) {
        try {
          for (const t of JSON.parse(p.tags)) tagSet.add(t);
        } catch { /* ignore */ }
      }
    }
    return [...tagSet].sort();
  }, [allPlaylists]);

  const hasBrokenTracks = useMemo(() => {
    if (!tracks) return false;
    return tracks.some(
      (t) => t.spotifyUri?.startsWith("spotify:local:"),
    );
  }, [tracks]);

  // Disable all action buttons when any operation is in progress
  const anyBusy = pull.isPending || push.isPending || repair.isPending || startSync.isPending || createLexicon.isPending || rescan.isPending;

  const handleRepair = useCallback(async () => {
    if (!id) return;
    try {
      const report = await repair.mutateAsync({ id });
      setRepairReport(report);
      setAcceptedReview(new Set());
      setRepairedPlaylist(null);
      createRepairedMut.reset();
      acceptRepairMut.reset();
      setRepairOpen(true);
    } catch {
      // error handled by mutation state
    }
  }, [id, repair, createRepairedMut, acceptRepairMut]);

  const handleCreateRepaired = useCallback(async () => {
    if (!id) return;
    try {
      setRepairedPlaylist(await createRepairedMut.mutateAsync({ id, acceptReview: [...acceptedReview] }));
    } catch {
      // error handled by mutation state
    }
  }, [id, acceptedReview, createRepairedMut]);

  const handleAcceptRepair = useCallback(async () => {
    if (!id || !repairedPlaylist) return;
    try {
      await acceptRepairMut.mutateAsync({ id, repairedSpotifyId: repairedPlaylist.spotifyId });
      setRepairOpen(false);
      setRepairReport(null);
    } catch {
      // error handled by mutation state
    }
  }, [id, repairedPlaylist, acceptRepairMut]);

  const tagSuggestions = useMemo(() => {
    if (!tagInput) return [];
    const q = tagInput.toLowerCase();
    const currentLower = new Set(currentTags.map((t) => t.toLowerCase()));
    return allExistingTags.filter(
      (t) => t.toLowerCase().includes(q) && !currentLower.has(t.toLowerCase()),
    );
  }, [tagInput, allExistingTags, currentTags]);

  const handleAddTag = useCallback((tag: string) => {
    if (!id || !tag.trim()) return;
    const trimmed = tag.trim();
    const lower = trimmed.toLowerCase();
    if (currentTags.some((t) => t.toLowerCase() === lower)) return;
    const newTags = [...currentTags, trimmed];
    updateMeta.mutate({ id, meta: { tags: newTags } });
    setTagInput("");
    setShowTagSuggestions(false);
  }, [id, currentTags, updateMeta]);

  const handleRemoveTag = useCallback((tag: string) => {
    if (!id) return;
    const newTags = currentTags.filter((t) => t !== tag);
    updateMeta.mutate({ id, meta: { tags: newTags } });
  }, [id, currentTags, updateMeta]);

  const handleTogglePin = useCallback(() => {
    if (!id || !playlist) return;
    updateMeta.mutate({ id, meta: { pinned: !playlist.pinned } });
  }, [id, playlist, updateMeta]);

  const handleSaveNotes = useCallback((value: string) => {
    if (!id) return;
    updateMeta.mutate({ id, meta: { notes: value } });
  }, [id, updateMeta]);

  if (playlistLoading || tracksLoading) return <p className="text-muted">Loading...</p>;
  if (!playlist) return <p className="text-muted">Playlist not found</p>;

  return (
    <>
      <div className="page-header">
        <div>
          <Link to={playlistsListHref()} className="text-muted text-sm">
            ← Playlists
          </Link>
          <h2 style={{ marginTop: "0.25rem", display: "flex", alignItems: "center", gap: "0.5rem" }}>
            {playlist.name}
            <SpotifyPlayButton type="playlist" spotifyId={playlist.spotifyId} size={18} />
          </h2>
          <span className="text-muted text-sm">{playlist.trackCount} tracks</span>
        </div>
        <div className="flex gap-1">
          <button
            onClick={handleTogglePin}
            disabled={updateMeta.isPending}
          >
            {playlist.pinned ? "Unpin" : "Pin"}
          </button>
          <button
            onClick={() => pull.mutate(playlist.id)}
            disabled={anyBusy || !playlist.spotifyId}
          >
            {pull.isPending ? "Pulling..." : "Pull from Spotify"}
          </button>
          <button className="primary" onClick={handleStartSync} disabled={anyBusy || (!!syncPhase && syncPhase !== "done")}>
            Match & Tag in Lexicon
          </button>
          {syncBadge === "syncing" && (
            <span className="badge badge-blue sync-badge" onClick={() => navigate("/logs")} title="View logs">
              Syncing...
            </span>
          )}
          {syncBadge === "done" && (
            <span className="badge badge-green sync-badge" onClick={() => navigate("/logs")} title="View logs">
              Synced ✓
            </span>
          )}
          {syncBadge === "error" && (
            <span className="badge badge-red sync-badge" onClick={() => navigate("/logs")} title="View logs">
              Error
            </span>
          )}
          {hasBrokenTracks && (
            <>
              <button
                onClick={handleRepair}
                disabled={anyBusy}
                style={{ borderColor: "var(--warning)", color: "var(--warning)" }}
              >
                {repair.isPending ? "Searching..." : "Repair"}
              </button>
            </>
          )}
          <button
            onClick={() => {
              push.mutate({ id: playlist.id }, {
                onSuccess: (data) => {
                  if (data.requiresConfirmation) {
                    if (confirm(data.confirmationMessage ?? `Remove ${data.tracksRemoved} tracks?`)) {
                      push.mutate({ id: playlist.id, confirmed: true });
                    }
                  }
                },
              });
            }}
            disabled={anyBusy || playlist.isOwned === 0}
          >
            {push.isPending ? "Pushing..." : playlist.spotifyId ? "Push to Spotify" : "Create on Spotify"}
          </button>
          <button
            onClick={() => createLexicon.mutate(playlist.id)}
            disabled={anyBusy}
          >
            {createLexicon.isPending ? "Creating..." : "Create Lexicon Playlist"}
          </button>
          <button
            onClick={() => rescan.mutate(playlist.id)}
            disabled={anyBusy}
            title="Reconcile with Lexicon: reset stale matches, re-queue lost downloads, re-match and re-tag"
          >
            {rescan.isPending ? "Re-scanning..." : "Re-scan"}
          </button>
          <button
            onClick={() => { setNewName(playlist.name); setRenameOpen(true); }}
            disabled={anyBusy || playlist.isOwned === 0}
          >
            Rename
          </button>
          <button
            className="danger"
            onClick={() => setDeleteOpen(true)}
            disabled={anyBusy || playlist.isOwned === 0}
          >
            Delete
          </button>
        </div>
      </div>

      {/* Pull result */}
      {pull.isSuccess && (
        <div className="text-sm" style={{ color: "var(--accent)", marginBottom: "0.5rem" }}>
          Pull: {pull.data.added} added, {pull.data.removed} removed, {pull.data.updated} updated
        </div>
      )}
      {pull.isError && (
        <div className="text-sm" style={{ color: "var(--danger)", marginBottom: "0.5rem" }}>
          Pull failed: {pull.error.message}
        </div>
      )}

      {/* Push result */}
      {push.isSuccess && !push.data.requiresConfirmation && (
        <div className="text-sm" style={{ color: "var(--accent)", marginBottom: "0.5rem" }}>
          {push.data.created ? "Created on Spotify: " : "Push: "}
          {push.data.tracksAdded} added, {push.data.tracksRemoved} removed{push.data.renamed ? ", renamed" : ""}{push.data.descriptionUpdated ? ", description updated" : ""}
          {push.data.unmatched && push.data.unmatched.length > 0 && (
            <> — {push.data.unmatched.length} skipped (no Spotify match): {push.data.unmatched.map(t => `${t.artist} — ${t.title}`).join("; ")}</>
          )}
        </div>
      )}
      {push.isError && (
        <div className="text-sm" style={{ color: "var(--danger)", marginBottom: "0.5rem" }}>
          Push failed: {push.error.message}
        </div>
      )}

      {/* Lexicon playlist result */}
      {createLexicon.isSuccess && (
        <div
          className="text-sm"
          style={{ color: createLexicon.data.warning ? "var(--warning)" : "var(--accent)", marginBottom: "0.5rem" }}
        >
          Lexicon playlist: {createLexicon.data.trackCount} of {createLexicon.data.requested} tracks added, {createLexicon.data.skipped} unmatched
          {createLexicon.data.warning ? ` — ${createLexicon.data.warning}` : ""}
        </div>
      )}
      {createLexicon.isError && (
        <div className="text-sm" style={{ color: "var(--danger)", marginBottom: "0.5rem" }}>
          Lexicon playlist failed: {createLexicon.error.message}
        </div>
      )}
      {rescan.isSuccess && (
        <div className="text-sm" style={{ color: "var(--accent)", marginBottom: "0.5rem" }}>
          Re-scan: {rescan.data.staleMatchesReset} stale matches reset, {rescan.data.phantomsCleaned} phantoms cleaned,{" "}
          {rescan.data.requeuedForDownload} re-queued for download, {rescan.data.awaitingLexiconImport} awaiting Lexicon import — re-match queued
          {rescan.data.needsMatchReview > 0 && (
            <div>{rescan.data.needsMatchReview} lost their file but are still listed in Lexicon — they need a match review</div>
          )}
          {rescan.data.heldForDecision > 0 && (
            <div style={{ color: "var(--warning)" }}>
              {rescan.data.heldForDecision} lost files held, not re-queued — decide on the <Link to="/wishlist">Wishlist</Link> page
            </div>
          )}
        </div>
      )}
      {rescan.isError && (
        <div className="text-sm" style={{ color: "var(--danger)", marginBottom: "0.5rem" }}>
          Re-scan failed: {rescan.error.message}
        </div>
      )}

      {/* Repair error */}
      {repair.isError && (
        <div className="text-sm" style={{ color: "var(--danger)", marginBottom: "0.5rem" }}>
          Repair failed: {repair.error.message}
        </div>
      )}

      {/* Tags + Notes — compact single row */}
      <div style={{ display: "flex", gap: "1rem", alignItems: "center", marginBottom: "0.75rem" }}>
        {/* Tags */}
        <div style={{ flex: "0 1 auto" }}>
          <div className="flex items-center gap-1" style={{ flexWrap: "wrap" }}>
            <span className="text-muted text-sm" style={{ marginRight: "0.25rem" }}>Tags:</span>
            {currentTags.map((tag) => (
              <span key={tag} className="badge badge-blue" style={{ cursor: "pointer", fontSize: "0.75rem" }} onClick={() => handleRemoveTag(tag)} title="Click to remove">
                {tag} ×
              </span>
            ))}
            <div style={{ position: "relative", display: "inline-block" }}>
              <input
                type="text"
                placeholder="Add…"
                value={tagInput}
                onChange={(e) => { setTagInput(e.target.value); setShowTagSuggestions(true); }}
                onKeyDown={(e) => {
                  if (e.key === "Enter") {
                    e.preventDefault();
                    handleAddTag(tagInput);
                  }
                }}
                onFocus={() => setShowTagSuggestions(true)}
                onBlur={() => setTimeout(() => setShowTagSuggestions(false), 200)}
                style={{ width: 100, padding: "0.15rem 0.4rem", fontSize: "0.8rem" }}
              />
              {showTagSuggestions && tagSuggestions.length > 0 && (
                <div style={{
                  position: "absolute",
                  top: "100%",
                  left: 0,
                  width: 180,
                  background: "var(--bg-card)",
                  border: "1px solid var(--border)",
                  borderRadius: "var(--radius)",
                  zIndex: 10,
                  maxHeight: 150,
                  overflowY: "auto",
                }}>
                  {tagSuggestions.map((s) => (
                    <div
                      key={s}
                      style={{ padding: "0.25rem 0.5rem", cursor: "pointer", fontSize: "0.8rem" }}
                      onMouseDown={(e) => { e.preventDefault(); handleAddTag(s); }}
                    >
                      {s}
                    </div>
                  ))}
                </div>
              )}
            </div>
          </div>
        </div>
        <span className="text-muted" style={{ fontSize: "0.75rem" }}>|</span>
        {/* Notes */}
        <div style={{ flex: "0 0 250px" }}>
          <textarea
            placeholder="Notes…"
            style={{
              width: "100%",
              minHeight: 28,
              maxHeight: 28,
              resize: "vertical",
              padding: "0.25rem 0.4rem",
              fontSize: "0.8rem",
              background: "var(--bg)",
              color: "var(--text)",
              border: "1px solid var(--border)",
              borderRadius: "var(--radius)",
              fontFamily: "var(--font)",
            }}
            value={notesValue ?? playlist.notes ?? ""}
            onChange={(e) => setNotesValue(e.target.value)}
            onBlur={() => {
              const val = notesValue ?? "";
              if (val !== (playlist.notes ?? "")) {
                handleSaveNotes(val);
              }
            }}
          />
        </div>
        <span className="text-muted" style={{ fontSize: "0.75rem" }}>|</span>
        <label className="text-sm text-muted" style={{ display: "flex", alignItems: "center", gap: "0.3rem", cursor: "pointer" }} title="When enabled, the playlist name segments (split by /) are added as tags during Lexicon match & tag.">
          <input
            type="checkbox"
            checked={(playlist.tagFromName ?? 1) === 1}
            onChange={(e) => {
              if (id) updateMeta.mutate({ id, meta: { tagFromName: e.target.checked } });
            }}
          />
          Tag from name
        </label>
      </div>

      {/* Track list */}
      <div className="card">
        <div className="flex items-center justify-between" style={{ marginBottom: "0.5rem" }}>
          <span className="text-muted text-sm">
            {formatTotalDuration(totalDurationMs, tracks?.length ?? 0)}
          </span>
          <select
            value={statusFilter}
            onChange={(e) => setStatusFilter(e.target.value)}
            style={{ width: 140 }}
          >
            <option value="">All statuses</option>
            <option value="in_lexicon">In Lexicon</option>
            <option value="downloaded">Downloaded</option>
            <option value="downloading">Downloading</option>
            <option value="pending_review">Pending Review</option>
            <option value="download_failed">Failed</option>
            <option value="search_failed">Not Found</option>
            <option value="wishlisted">Wishlisted</option>
            <option value="not_matched">Not Matched</option>
            <option value="local">Local/Broken</option>
          </select>
          <input
            type="text"
            placeholder="Filter by title or artist…"
            value={trackSearch}
            onChange={(e) => setTrackSearch(e.target.value)}
            style={{ width: 220 }}
          />
        </div>
        <table style={{ tableLayout: "fixed" }}>
          <colgroup>
            <col style={{ width: 35 }} />
            <col style={{ width: "30%" }} />
            <col style={{ width: "25%" }} />
            <col style={{ width: "25%" }} />
            <col style={{ width: 55 }} />
            <col style={{ width: 90 }} />
          </colgroup>
          <thead>
            <tr>
              <ThSort label="#" sortKey="position" active={trackSortKey} dir={trackSortDir} onSort={handleTrackSort} />
              <ThSort label="Title" sortKey="title" active={trackSortKey} dir={trackSortDir} onSort={handleTrackSort} />
              <ThSort label="Artist" sortKey="artist" active={trackSortKey} dir={trackSortDir} onSort={handleTrackSort} />
              <ThSort label="Album" sortKey="album" active={trackSortKey} dir={trackSortDir} onSort={handleTrackSort} />
              <ThSort label="Duration" sortKey="durationMs" active={trackSortKey} dir={trackSortDir} onSort={handleTrackSort} />
              <ThSort label="Status" sortKey="trackStatus" active={trackSortKey} dir={trackSortDir} onSort={handleTrackSort} />
            </tr>
          </thead>
          <tbody>
            {filteredTracks.map((t, i) => {
              const isBroken = t.spotifyUri?.startsWith("spotify:local:") ?? false;
              return (
              <tr key={t.id} onClick={() => navigate(`/tracks/${t.id}`)} style={{ cursor: "pointer", opacity: isBroken ? 0.5 : 1, background: isBroken ? "rgba(231,76,60,0.05)" : undefined }}>
                <td className="text-muted">{(t.position ?? i) + 1}</td>
                <td style={{ display: "flex", alignItems: "center", gap: "0.4rem", overflow: "hidden" }} onClick={(e) => e.stopPropagation()}>
                  <SpotifyPlayButton type="track" spotifyId={t.spotifyId} size={14} />
                  {t.trackStatus === "in_lexicon" && (
                    <LocalPlayButton url={`/api/tracks/${t.id}/audio`} label={`${t.artist} — ${t.title}`} size={14} />
                  )}
                  <span onClick={() => navigate(`/tracks/${t.id}`)} style={{ cursor: "pointer", overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }} title={t.title}>{t.title}</span>
                </td>
                <td className="text-muted" style={{ overflow: "hidden", textOverflow: "ellipsis" }} title={t.artist}>{t.artist}</td>
                <td className="text-muted" style={{ overflow: "hidden", textOverflow: "ellipsis" }} title={t.album ?? ""}>{t.album ?? ""}</td>
                <td className="text-muted mono text-sm">{formatDuration(t.durationMs)}</td>
                <td>
                  {isBroken
                    ? <span className="badge badge-red">Local</span>
                    : <StatusBadge status={t.trackStatus} />
                  }
                </td>
              </tr>
              );
            })}
            {filteredTracks.length === 0 && tracks && tracks.length > 0 && (
              <tr>
                <td colSpan={6} className="text-muted">No tracks match your filter.</td>
              </tr>
            )}
          </tbody>
        </table>
      </div>

      {/* Rename modal */}
      {renameOpen && (
        <div className="modal-overlay" onClick={() => setRenameOpen(false)}>
          <div className="card modal" onClick={(e) => e.stopPropagation()}>
            <h3 style={{ marginBottom: "0.5rem" }}>Rename Playlist</h3>
            <form onSubmit={async (e) => {
              e.preventDefault();
              if (!newName.trim() || newName.trim() === playlist.name) return;
              await rename.mutateAsync({ id: playlist.id, name: newName.trim() });
              setRenameOpen(false);
            }}>
              <input
                type="text"
                value={newName}
                onChange={(e) => setNewName(e.target.value)}
                style={{ width: "100%", marginBottom: "0.5rem" }}
                autoFocus
              />
              <div className="flex gap-1" style={{ justifyContent: "flex-end" }}>
                <button type="button" onClick={() => setRenameOpen(false)}>Cancel</button>
                <button type="submit" className="primary" disabled={rename.isPending || !newName.trim() || newName.trim() === playlist.name}>
                  {rename.isPending ? "Renaming..." : "Rename"}
                </button>
              </div>
              {rename.isError && <p style={{ color: "var(--danger)", marginTop: "0.3rem" }}>{rename.error.message}</p>}
            </form>
          </div>
        </div>
      )}

      {/* Delete modal */}
      {deleteOpen && (
        <div className="modal-overlay" onClick={() => setDeleteOpen(false)}>
          <div className="card modal" onClick={(e) => e.stopPropagation()}>
            <h3 style={{ marginBottom: "0.5rem" }}>Delete Playlist</h3>
            <p style={{ marginBottom: "0.5rem" }}>
              Delete <strong>{playlist.name}</strong> ({playlist.trackCount} tracks) from the local database?
            </p>
            <p className="text-muted text-sm" style={{ marginBottom: "0.75rem" }}>
              This does not delete the playlist from Spotify.
            </p>
            <div className="flex gap-1" style={{ justifyContent: "flex-end" }}>
              <button onClick={() => setDeleteOpen(false)}>Cancel</button>
              <button className="danger" disabled={del.isPending} onClick={async () => {
                await del.mutateAsync(playlist.id);
                navigate(playlistsListHref());
              }}>
                {del.isPending ? "Deleting..." : "Delete"}
              </button>
            </div>
            {del.isError && <p style={{ color: "var(--danger)", marginTop: "0.3rem" }}>{del.error.message}</p>}
          </div>
        </div>
      )}

      {/* Repair report modal */}
      {repairOpen && repairReport && (
        <div className="modal-overlay" onClick={() => { setRepairOpen(false); setRepairReport(null); }}>
          <div className="card modal" onClick={(e) => e.stopPropagation()} style={{ minWidth: 500, maxWidth: 700 }}>
            <h3 style={{ marginBottom: "0.5rem" }}>Repair Report</h3>
            <p className="text-sm" style={{ marginBottom: "0.5rem", color: "var(--text-muted)" }}>
              {repairReport.replaced.length} found, {repairReport.review.length} to check, {repairReport.kept} kept
              {repairReport.notFound.length > 0 && (
                <span style={{ color: "var(--danger)" }}>
                  , {repairReport.notFound.length} not found on Spotify
                </span>
              )}
              {repairReport.failed.length > 0 && (
                <span style={{ color: "var(--danger)" }}>
                  , {repairReport.failed.length} searches failed (close and repair again)
                </span>
              )}
            </p>

            {repairReport.review.length > 0 && (
              <div style={{ marginBottom: "0.5rem" }}>
                <h4 className="text-sm" style={{ color: "var(--warning)", marginBottom: "0.25rem" }}>To check (tick the ones to add)</h4>
                <table style={{ tableLayout: "fixed" }}>
                  <colgroup>
                    <col style={{ width: "6%" }} />
                    <col style={{ width: "36%" }} />
                    <col style={{ width: "36%" }} />
                    <col style={{ width: "22%" }} />
                  </colgroup>
                  <thead>
                    <tr>
                      <th></th>
                      <th>Original</th>
                      <th>Replacement</th>
                      <th>Why</th>
                    </tr>
                  </thead>
                  <tbody>
                    {repairReport.review.map((r) => (
                      <tr key={r.original.id}>
                        <td>
                          <input
                            type="checkbox"
                            aria-label={`Add ${r.replacement.artist} — ${r.replacement.title}`}
                            disabled={repairedPlaylist !== null || createRepairedMut.isPending}
                            checked={acceptedReview.has(r.original.id)}
                            onChange={() => setAcceptedReview((prev) => {
                              const next = new Set(prev);
                              if (!next.delete(r.original.id)) next.add(r.original.id);
                              return next;
                            })}
                          />
                        </td>
                        <td style={{ overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }} title={`${r.original.artist} — ${r.original.title}`}>
                          <span className="text-muted">{r.original.artist}</span> — {r.original.title}
                        </td>
                        <td style={{ overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }} title={`${r.replacement.artist} — ${r.replacement.title}`}>
                          <span className="text-muted">{r.replacement.artist}</span> — {r.replacement.title}
                        </td>
                        <td className="text-muted" style={{ overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }} title={r.reasons.join(", ")}>
                          {r.reasons.join(", ")}{r.durationDiff !== null && ` (${r.durationDiff > 0 ? "+" : ""}${r.durationDiff}s)`}
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}

            {repairReport.replaced.length > 0 && (
              <div style={{ marginBottom: "0.5rem" }}>
                <h4 className="text-sm" style={{ color: "var(--accent)", marginBottom: "0.25rem" }}>Found</h4>
                <table style={{ tableLayout: "fixed" }}>
                  <colgroup>
                    <col style={{ width: "50%" }} />
                    <col style={{ width: "50%" }} />
                  </colgroup>
                  <thead>
                    <tr>
                      <th>Original</th>
                      <th>Replacement</th>
                    </tr>
                  </thead>
                  <tbody>
                    {repairReport.replaced.map((r, i) => (
                      <tr key={i}>
                        <td style={{ overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }} title={`${r.original.artist} — ${r.original.title}`}>
                          <span className="text-muted">{r.original.artist}</span> — {r.original.title}
                        </td>
                        <td style={{ overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }} title={`${r.replacement.artist} — ${r.replacement.title}`}>
                          <span className="text-muted">{r.replacement.artist}</span> — {r.replacement.title}
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}

            {repairReport.notFound.length > 0 && (
              <div style={{ marginBottom: "0.5rem" }}>
                <h4 className="text-sm" style={{ color: "var(--danger)", marginBottom: "0.25rem" }}>Not Found</h4>
                <table style={{ tableLayout: "fixed" }}>
                  <colgroup>
                    <col style={{ width: "40%" }} />
                    <col style={{ width: "60%" }} />
                  </colgroup>
                  <thead>
                    <tr>
                      <th>Artist</th>
                      <th>Title</th>
                    </tr>
                  </thead>
                  <tbody>
                    {repairReport.notFound.map((t, i) => (
                      <tr key={i}>
                        <td className="text-muted" style={{ overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }} title={t.artist}>{t.artist}</td>
                        <td style={{ overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }} title={t.title}>{t.title}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}

            {repairedPlaylist && (
              <p className="text-sm" style={{ marginTop: "0.5rem" }}>
                Created “{repairedPlaylist.name}” with {repairedPlaylist.added} tracks. The original is unchanged.
                {repairedPlaylist.missing > 0 && (
                  <span style={{ color: "var(--danger)" }}>
                    {" "}{repairedPlaylist.missing} of its tracks are not in the new one, and Spotify can’t add local files back after a delete.
                  </span>
                )}
              </p>
            )}
            <div className="flex gap-1" style={{ justifyContent: "flex-end", marginTop: "0.75rem" }}>
              <button onClick={() => { setRepairOpen(false); setRepairReport(null); }}>{repairedPlaylist ? "Keep both" : "Cancel"}</button>
              {repairedPlaylist ? (
                <button
                  style={{ borderColor: "var(--danger)", color: "var(--danger)" }}
                  disabled={acceptRepairMut.isPending}
                  onClick={handleAcceptRepair}
                >
                  {acceptRepairMut.isPending ? "Replacing..." : "Delete original and use this one"}
                </button>
              ) : (
                <button
                  className="primary"
                  disabled={createRepairedMut.isPending || repairReport.failed.length > 0 || repairReport.replaced.length + repairReport.kept + acceptedReview.size === 0}
                  onClick={handleCreateRepaired}
                >
                  {createRepairedMut.isPending ? "Creating..." : "Create repaired playlist"}
                </button>
              )}
            </div>
            {createRepairedMut.isError && <p style={{ color: "var(--danger)", marginTop: "0.3rem" }}>{createRepairedMut.error.message}</p>}
            {acceptRepairMut.isError && <p style={{ color: "var(--danger)", marginTop: "0.3rem" }}>{acceptRepairMut.error.message}</p>}
          </div>
        </div>
      )}
    </>
  );
}

function ThSort({
  label,
  sortKey,
  active,
  dir,
  onSort,
  className,
}: {
  label: string;
  sortKey: TrackSortKey;
  active: TrackSortKey;
  dir: SortDir;
  onSort: (key: TrackSortKey) => void;
  className?: string;
}) {
  return (
    <th className={className} onClick={() => onSort(sortKey)} style={{ cursor: "pointer", userSelect: "none" }}>
      {label} {active === sortKey ? (dir === "asc" ? "▲" : "▼") : ""}
    </th>
  );
}
