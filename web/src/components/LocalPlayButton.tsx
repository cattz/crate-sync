import { useState } from "react";

// Single shared player: starting one file stops the previous one
let currentAudio: HTMLAudioElement | null = null;
let currentStop: (() => void) | null = null;

export function LocalPlayButton({ url, size = 13 }: { url: string; size?: number }) {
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
