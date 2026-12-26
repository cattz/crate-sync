import { useState, useMemo } from "react";
import { useWishlist, useRemoveFromWishlist, useRetryWishlistItem, useWishlistRun, useShelved, useRetryShelved, useHeldRequeues, useReleaseHeldRequeues } from "../api/hooks.js";
import type { WishlistItem } from "../api/client.js";
import { useMultiSelect } from "../hooks/useMultiSelect.js";
import { BulkToolbar } from "../components/BulkToolbar.js";

function formatTime(ms: number | null) {
  if (!ms) return "—";
  return new Date(ms).toLocaleString(undefined, {
    month: "short",
    day: "numeric",
    hour: "2-digit",
    minute: "2-digit",
  });
}

function formatRelative(ms: number | null): string {
  if (!ms) return "—";
  const diff = ms - Date.now();
  if (diff <= 0) return "overdue";
  const hours = Math.floor(diff / 3_600_000);
  const days = Math.floor(hours / 24);
  if (days > 0) return `${days}d ${hours % 24}h`;
  const mins = Math.floor(diff / 60_000);
  if (hours > 0) return `${hours}h ${mins % 60}m`;
  return `${mins}m`;
}

function WishlistRow({
  item,
  isSelected,
  onToggle,
  onRetry,
  onRemove,
  isRetrying,
  isRemoving,
}: {
  item: WishlistItem;
  isSelected: boolean;
  onToggle: () => void;
  onRetry: () => void;
  onRemove: () => void;
  isRetrying: boolean;
  isRemoving: boolean;
}) {
  return (
    <tr>
      <td>
        <input type="checkbox" checked={isSelected} onChange={onToggle} />
      </td>
      <td
        style={{ overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}
        title={`${item.trackArtist} — ${item.trackTitle}`}
      >
        {item.trackTitle} <span className="text-muted">— {item.trackArtist}</span>
      </td>
      <td className="text-muted text-sm">{item.playlistName ?? "—"}</td>
      <td className="text-sm" style={{ textAlign: "center" }}>{item.wishlistRetries ?? 0}</td>
      <td className="text-muted text-sm">{formatRelative(item.nextRetryAt)}</td>
      <td
        className="text-sm"
        style={{ overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap", color: item.error ? "var(--danger)" : undefined }}
        title={item.error ?? ""}
      >
        {item.error ?? ""}
      </td>
      <td>
        <div className="flex gap-1">
          <button
            onClick={onRetry}
            disabled={isRetrying}
            title="Force retry search now"
          >
            Retry
          </button>
          <button
            className="danger"
            onClick={onRemove}
            disabled={isRemoving}
            title="Remove from wishlist"
          >
            Remove
          </button>
        </div>
      </td>
    </tr>
  );
}

export function Wishlist() {
  const { data: wishlist, isLoading } = useWishlist();
  const retryItem = useRetryWishlistItem();
  const removeItem = useRemoveFromWishlist();
  const wishlistRun = useWishlistRun();
  const selection = useMultiSelect();
  const [search, setSearch] = useState("");
  const [bulkRemoving, setBulkRemoving] = useState(false);

  const filtered = useMemo(() => {
    if (!wishlist) return [];
    if (!search) return wishlist;
    const q = search.toLowerCase();
    return wishlist.filter(
      (w) =>
        w.trackTitle.toLowerCase().includes(q) ||
        w.trackArtist.toLowerCase().includes(q),
    );
  }, [wishlist, search]);

  const handleBulkRemove = async () => {
    setBulkRemoving(true);
    const ids = [...selection.selected];
    for (const id of ids) {
      try {
        await removeItem.mutateAsync(id);
      } catch {
        // continue with remaining
      }
    }
    selection.clear();
    setBulkRemoving(false);
  };

  if (isLoading) return <p className="text-muted">Loading wishlist...</p>;

  return (
    <>
      <div className="page-header">
        <h2>
          Wishlist
          {wishlist && wishlist.length > 0 && (
            <span className="badge badge-yellow" style={{ marginLeft: "0.5rem", fontSize: "0.8rem" }}>
              {wishlist.length}
            </span>
          )}
        </h2>
        <div className="flex gap-1">
          <input
            type="text"
            placeholder="Search by title or artist..."
            value={search}
            onChange={(e) => setSearch(e.target.value)}
            style={{ width: 220 }}
          />
          <button
            onClick={() => wishlistRun.mutate()}
            disabled={wishlistRun.isPending}
          >
            {wishlistRun.isPending
              ? "Running..."
              : wishlistRun.isSuccess
                ? `Queued (job ${wishlistRun.data.jobId.slice(0, 8)})`
                : "Run Wishlist"}
          </button>
        </div>
      </div>

      <div className="card" style={{ overflow: "hidden" }}>
        <table style={{ width: "100%", tableLayout: "fixed" }}>
          <colgroup>
            <col style={{ width: 30 }} />
            <col style={{ width: "28%" }} />
            <col style={{ width: "14%" }} />
            <col style={{ width: "6%" }} />
            <col style={{ width: "10%" }} />
            <col style={{ width: "24%" }} />
            <col style={{ width: "13%" }} />
          </colgroup>
          <thead>
            <tr>
              <th>
                <input
                  type="checkbox"
                  checked={filtered.length > 0 && selection.count === filtered.length}
                  ref={(el) => {
                    if (el) el.indeterminate = selection.count > 0 && selection.count < filtered.length;
                  }}
                  onChange={() => {
                    if (selection.count === filtered.length) {
                      selection.clear();
                    } else {
                      selection.selectAll(filtered.map((w) => w.id));
                    }
                  }}
                />
              </th>
              <th>Track</th>
              <th>Playlist</th>
              <th style={{ textAlign: "center" }}>Retries</th>
              <th>Next Retry</th>
              <th>Error / Reason</th>
              <th>Actions</th>
            </tr>
          </thead>
          <tbody>
            {filtered.map((item) => (
              <WishlistRow
                key={item.id}
                item={item}
                isSelected={selection.isSelected(item.id)}
                onToggle={() => selection.toggle(item.id)}
                onRetry={() => retryItem.mutate(item.id)}
                onRemove={() => removeItem.mutate(item.id)}
                isRetrying={retryItem.isPending}
                isRemoving={removeItem.isPending}
              />
            ))}
            {filtered.length === 0 && (
              <tr>
                <td colSpan={7} className="text-muted">
                  {search ? "No wishlisted tracks match your search." : "No wishlisted tracks."}
                </td>
              </tr>
            )}
          </tbody>
        </table>
      </div>

      <BulkToolbar count={selection.count} onClear={selection.clear}>
        <button
          className="danger"
          onClick={handleBulkRemove}
          disabled={bulkRemoving}
        >
          {bulkRemoving ? "Removing..." : `Remove Selected (${selection.count})`}
        </button>
      </BulkToolbar>

      <HeldSection />
      <ShelvedSection />
    </>
  );
}

/** Lost downloads the reconcile sweep held instead of re-queueing (bg91). */
function HeldSection() {
  const { data: report } = useHeldRequeues();
  const release = useReleaseHeldRequeues();
  const [selected, setSelected] = useState<Set<string | null>>(new Set());

  const items = report?.held ?? [];
  const needsReview = report?.needsReview ?? 0;
  if (items.length === 0 && needsReview === 0 && !release.isSuccess) return null;

  const total = (h: (typeof items)[number]) => h.overCap + h.storageUnavailable;
  const chosen = items.filter((h) => selected.has(h.playlistId));
  const chosenTotal = chosen.reduce((n, h) => n + total(h), 0);
  const allSelected = items.length > 0 && chosen.length === items.length;

  const toggle = (id: string | null) =>
    setSelected((prev) => {
      const next = new Set(prev);
      next.has(id) ? next.delete(id) : next.add(id);
      return next;
    });

  return (
    <>
      <div className="page-header" style={{ marginTop: "1.5rem" }}>
        <h2>
          Held re-queues
          <span className="badge badge-yellow" style={{ marginLeft: "0.5rem", fontSize: "0.8rem" }}>
            {items.reduce((n, h) => n + total(h), 0)}
          </span>
        </h2>
        <span className="text-muted text-sm">
          Downloaded files that went missing. Check the storage first: re-queueing downloads them again.
        </span>
      </div>

      {needsReview > 0 && (
        <div className="text-sm text-muted" style={{ marginBottom: "0.5rem" }}>
          {needsReview} more lost their file but are still listed in Lexicon — they need a match review, not a download.
        </div>
      )}
      {release.isSuccess && (
        <div
          className="text-sm"
          style={{ color: release.data.changed.length > 0 ? "var(--warning)" : "var(--accent)", marginBottom: "0.5rem" }}
        >
          {release.data.requeued} re-queued — the list updates after the wishlist run
          {release.data.changed.length > 0 &&
            `; ${release.data.changed.length} playlist(s) skipped because more files went missing since this list was made`}
        </div>
      )}
      {release.isError && (
        <div className="text-sm" style={{ color: "var(--danger)", marginBottom: "0.5rem" }}>
          Re-queue failed: {release.error.message}
        </div>
      )}

      {items.length > 0 && (
        <div className="card" style={{ overflow: "hidden" }}>
          <table style={{ width: "100%", tableLayout: "fixed" }}>
            <colgroup>
              <col style={{ width: 30 }} />
              <col style={{ width: "28%" }} />
              <col style={{ width: "8%" }} />
              <col style={{ width: "22%" }} />
              <col />
            </colgroup>
            <thead>
              <tr>
                <th>
                  <input
                    type="checkbox"
                    checked={allSelected}
                    ref={(el) => { if (el) el.indeterminate = chosen.length > 0 && !allSelected; }}
                    onChange={() => setSelected(allSelected ? new Set() : new Set(items.map((h) => h.playlistId)))}
                  />
                </th>
                <th>Playlist</th>
                <th>Files</th>
                <th>Reason</th>
                <th>Last known path</th>
              </tr>
            </thead>
            <tbody>
              {items.map((h) => (
                <tr key={h.playlistId ?? "none"}>
                  <td><input type="checkbox" checked={selected.has(h.playlistId)} onChange={() => toggle(h.playlistId)} /></td>
                  <td style={{ overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }} title={h.playlistName ?? ""}>
                    {h.playlistName ?? "No playlist"}
                  </td>
                  <td>{total(h)}</td>
                  <td className="text-muted text-sm">
                    {[h.overCap > 0 && "Too many at once", h.storageUnavailable > 0 && "Folder missing"].filter(Boolean).join(", ")}
                  </td>
                  <td className="text-muted text-sm mono" style={{ overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }} title={h.samplePath ?? ""}>
                    {h.samplePath ?? "—"}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}

      <BulkToolbar count={chosen.length} onClear={() => setSelected(new Set())}>
        <button
          className="primary"
          disabled={release.isPending}
          onClick={() =>
            release.mutate(
              chosen.map((h) => ({ playlistId: h.playlistId, count: total(h) })),
              { onSuccess: () => setSelected(new Set()) },
            )
          }
        >
          {release.isPending ? "Re-queueing..." : `Re-queue Selected (${chosenTotal} files)`}
        </button>
      </BulkToolbar>
    </>
  );
}

/** Tracks that exhausted their wishlist retries (bg45 shelve-lite). */
function ShelvedSection() {
  const { data: shelved } = useShelved();
  const retry = useRetryShelved();
  const [selected, setSelected] = useState<Set<string>>(new Set());

  const items = shelved ?? [];
  if (items.length === 0) return null;

  const toggle = (id: string) =>
    setSelected((prev) => {
      const next = new Set(prev);
      next.has(id) ? next.delete(id) : next.add(id);
      return next;
    });
  const allSelected = items.length > 0 && selected.size === items.length;

  const retrySelected = () => {
    const ids = [...selected];
    if (ids.length === 0) return;
    retry.mutate(ids, { onSuccess: () => setSelected(new Set()) });
  };

  return (
    <>
      <div className="page-header" style={{ marginTop: "1.5rem" }}>
        <h2>
          Shelved
          <span className="badge badge-gray" style={{ marginLeft: "0.5rem", fontSize: "0.8rem" }}>{items.length}</span>
        </h2>
        <span className="text-muted text-sm">Gave up after exhausting retries — retry to re-open with a fresh budget.</span>
      </div>

      <div className="card" style={{ overflow: "hidden" }}>
        <table style={{ width: "100%", tableLayout: "fixed" }}>
          <colgroup>
            <col style={{ width: 30 }} />
            <col style={{ width: "34%" }} />
            <col style={{ width: "20%" }} />
            <col style={{ width: "8%" }} />
            <col style={{ width: "16%" }} />
          </colgroup>
          <thead>
            <tr>
              <th>
                <input
                  type="checkbox"
                  checked={allSelected}
                  ref={(el) => { if (el) el.indeterminate = selected.size > 0 && !allSelected; }}
                  onChange={() => setSelected(allSelected ? new Set() : new Set(items.map((i) => i.id)))}
                />
              </th>
              <th>Track</th>
              <th>Playlist</th>
              <th>Retries</th>
              <th>Gave up</th>
            </tr>
          </thead>
          <tbody>
            {items.map((s) => (
              <tr key={s.id}>
                <td><input type="checkbox" checked={selected.has(s.id)} onChange={() => toggle(s.id)} /></td>
                <td style={{ overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }} title={`${s.trackArtist} — ${s.trackTitle}`}>
                  {s.trackTitle} <span className="text-muted">— {s.trackArtist}</span>
                </td>
                <td className="text-muted text-sm" style={{ overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>{s.playlistName ?? "—"}</td>
                <td className="text-muted text-sm">{s.wishlistRetries ?? 0}</td>
                <td className="text-muted text-sm">{formatTime(s.completedAt)}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>

      <BulkToolbar count={selected.size} onClear={() => setSelected(new Set())}>
        <button className="primary" onClick={retrySelected} disabled={retry.isPending}>
          {retry.isPending ? "Retrying..." : `Retry Selected (${selected.size})`}
        </button>
      </BulkToolbar>
    </>
  );
}
