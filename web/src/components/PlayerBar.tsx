import { pause, resume, stop, useNowPlaying } from "./local-player.js";

/** Sidebar now-playing controls — visible on every page while a local file plays. */
export function PlayerBar() {
  const now = useNowPlaying();
  if (!now || now.error) return null;

  return (
    <div style={{ padding: "0.75rem 1rem", borderTop: "1px solid var(--border)", fontSize: "0.75rem" }}>
      <div
        className="text-muted"
        style={{ fontWeight: 500, textTransform: "uppercase", letterSpacing: "0.05em", marginBottom: "0.25rem", fontSize: "0.7rem" }}
      >
        {now.paused ? "Paused" : "Playing"}
      </div>
      <div
        title={now.label}
        style={{ overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap", marginBottom: "0.4rem" }}
      >
        {now.label}
      </div>
      <div className="flex gap-1">
        <button onClick={now.paused ? resume : pause} style={{ fontSize: "0.75rem", padding: "0.15rem 0.5rem" }}>
          {now.paused ? "Resume" : "Pause"}
        </button>
        <button onClick={stop} style={{ fontSize: "0.75rem", padding: "0.15rem 0.5rem" }}>
          Stop
        </button>
      </div>
    </div>
  );
}
