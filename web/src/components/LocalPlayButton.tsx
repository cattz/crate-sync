import { play, pause, resume, stop, useNowPlaying } from "./local-player.js";

export function LocalPlayButton({ url, label, size = 13 }: { url: string; label?: string; size?: number }) {
  const now = useNowPlaying();
  const isCurrent = now?.url === url;
  const failed = isCurrent && now.error;
  const playing = isCurrent && !now.error && !now.paused;

  const toggle = () => {
    if (playing) {
      pause();
    } else if (isCurrent && now.paused) {
      resume();
    } else {
      play(url, label ?? url);
    }
  };

  if (failed) {
    return (
      <span
        className="text-muted"
        title="Audio file not available"
        style={{ fontSize: size, cursor: "pointer" }}
        onClick={stop}
      >
        ✕
      </span>
    );
  }

  return (
    <button
      onClick={toggle}
      title={playing ? "Pause" : "Play local file"}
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
      {playing ? "❚❚" : "▶"}
    </button>
  );
}
