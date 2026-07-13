import { useSyncExternalStore } from "react";

// Single app-wide local-file player. State lives at module level so playback
// survives page navigation; the sidebar PlayerBar and every LocalPlayButton
// subscribe to the same store.

export interface NowPlaying {
  url: string;
  label: string;
  paused: boolean;
  error: boolean;
}

let audio: HTMLAudioElement | null = null;
let state: NowPlaying | null = null;
const listeners = new Set<() => void>();

function setState(next: NowPlaying | null) {
  state = next;
  for (const l of listeners) l();
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

export function useNowPlaying(): NowPlaying | null {
  return useSyncExternalStore(subscribe, () => state);
}

export function play(url: string, label: string): void {
  stop();
  const a = new Audio(url);
  a.onended = () => {
    if (audio === a) {
      audio = null;
      setState(null);
    }
  };
  a.onerror = () => {
    if (audio === a) {
      audio = null;
      setState({ url, label, paused: false, error: true });
    }
  };
  a.play().catch((err: unknown) => {
    // AbortError = interrupted by pause()/a new load — not a playback failure
    if ((err as { name?: string })?.name === "AbortError") return;
    if (audio === a) {
      audio = null;
      setState({ url, label, paused: false, error: true });
    }
  });
  audio = a;
  setState({ url, label, paused: false, error: false });
}

export function pause(): void {
  if (!audio || !state || state.paused) return;
  audio.pause();
  setState({ ...state, paused: true });
}

export function resume(): void {
  if (!audio || !state || !state.paused) return;
  const a = audio;
  a.play().catch((err: unknown) => {
    if ((err as { name?: string })?.name === "AbortError") return;
    if (audio === a) {
      audio = null;
      setState(state ? { ...state, paused: false, error: true } : null);
    }
  });
  setState({ ...state, paused: false });
}

export function stop(): void {
  if (audio) {
    audio.pause();
    audio = null;
  }
  setState(null);
}
