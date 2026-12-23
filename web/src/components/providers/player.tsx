"use client";

import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState, type ReactNode, type RefObject } from "react";
import { t } from "@/lib/i18n";

export type Track = {
  url: string;
  title: string;
  subtitle?: string;
  songId?: string;
};

export type AbLoop = { a: number | null; b: number | null };

type PlayerContextValue = {
  track: Track | null;
  playing: boolean;
  rate: number;
  loop: boolean;
  /** A/B loop for practising a passage (reset when the track changes). */
  abLoop: AbLoop;
  setAbLoop: (loop: AbLoop) => void;
  /** Play queue ("Alles anhören" – a setlist as practice playlist). */
  queue: Track[];
  queueIndex: number;
  playQueue: (tracks: Track[], startIndex?: number) => void;
  next: () => void;
  previous: () => void;
  audioRef: RefObject<HTMLAudioElement | null>;
  play: (track: Track) => void;
  toggle: () => void;
  seekBy: (seconds: number) => void;
  setRate: (rate: number) => void;
  setLoop: (loop: boolean) => void;
  close: () => void;
};

const PlayerContext = createContext<PlayerContextValue | null>(null);

/** Global audio player – keeps playing while navigating between pages. */
export function PlayerProvider({ children }: { children: ReactNode }) {
  const audioRef = useRef<HTMLAudioElement | null>(null);
  const [track, setTrack] = useState<Track | null>(null);
  const [playing, setPlaying] = useState(false);
  const [rate, setRateState] = useState(1);
  const [loop, setLoopState] = useState(false);
  const [abLoop, setAbLoopState] = useState<AbLoop>({ a: null, b: null });
  const [queue, setQueue] = useState<Track[]>([]);
  const [queueIndex, setQueueIndex] = useState(0);
  const abRef = useRef<AbLoop>({ a: null, b: null });
  const queueRef = useRef<{ tracks: Track[]; index: number }>({ tracks: [], index: 0 });
  const rateRef = useRef(1);
  const startQueueAt = useRef<(index: number) => void>(() => undefined);

  useEffect(() => {
    const audio = audioRef.current;
    if (!audio) return;
    const onPlay = () => setPlaying(true);
    const onPause = () => setPlaying(false);
    const onTime = () => {
      const { a, b } = abRef.current;
      if (a !== null && b !== null && b > a && audio.currentTime >= b) audio.currentTime = a;
    };
    const onEnded = () => {
      setPlaying(false);
      // Queue: continue with the next track (not when a single track is repeated).
      const { tracks, index } = queueRef.current;
      if (!audio.loop && index + 1 < tracks.length) startQueueAt.current(index + 1);
    };
    audio.addEventListener("play", onPlay);
    audio.addEventListener("pause", onPause);
    audio.addEventListener("ended", onEnded);
    audio.addEventListener("timeupdate", onTime);
    return () => {
      audio.removeEventListener("play", onPlay);
      audio.removeEventListener("pause", onPause);
      audio.removeEventListener("ended", onEnded);
      audio.removeEventListener("timeupdate", onTime);
    };
  }, []);

  const setAbLoop = useCallback((value: AbLoop) => {
    abRef.current = value;
    setAbLoopState(value);
  }, []);

  const load = useCallback((next: Track) => {
    const audio = audioRef.current;
    if (!audio) return;
    if (audio.src !== new URL(next.url, window.location.href).href) {
      audio.src = next.url;
      audio.playbackRate = rateRef.current;
      setAbLoop({ a: null, b: null });
    }
    setTrack(next);
    void audio.play().catch(() => setPlaying(false));
  }, [setAbLoop]);

  useEffect(() => {
    startQueueAt.current = (index: number) => {
      const tracks = queueRef.current.tracks;
      const item = tracks[index];
      if (!item) return;
      queueRef.current = { tracks, index };
      setQueueIndex(index);
      load(item);
    };
  }, [load]);

  const playQueue = useCallback((tracks: Track[], startIndex = 0) => {
    queueRef.current = { tracks, index: startIndex };
    setQueue(tracks);
    setQueueIndex(startIndex);
    const first = tracks[startIndex];
    if (first) load(first);
  }, [load]);

  const next = useCallback(() => startQueueAt.current(queueRef.current.index + 1), []);
  const previous = useCallback(() => {
    const audio = audioRef.current;
    // Like every player: "back" restarts the track first, a second press goes to the previous one.
    if (audio && audio.currentTime > 3) {
      audio.currentTime = abRef.current.a ?? 0;
      return;
    }
    startQueueAt.current(Math.max(0, queueRef.current.index - 1));
  }, []);

  // Media Session: lock screen / headset controls on phones.
  useEffect(() => {
    if (!track || !("mediaSession" in navigator)) return;
    navigator.mediaSession.metadata = new MediaMetadata({ title: track.title, artist: track.subtitle ?? "Bandival" });
    navigator.mediaSession.setActionHandler("play", () => void audioRef.current?.play());
    navigator.mediaSession.setActionHandler("pause", () => audioRef.current?.pause());
    navigator.mediaSession.setActionHandler("seekbackward", () => {
      if (audioRef.current) audioRef.current.currentTime = Math.max(0, audioRef.current.currentTime - 10);
    });
    navigator.mediaSession.setActionHandler("seekforward", () => {
      if (audioRef.current) audioRef.current.currentTime += 10;
    });
    const hasQueue = queueRef.current.tracks.length > 1;
    navigator.mediaSession.setActionHandler("nexttrack", hasQueue ? () => next() : null);
    navigator.mediaSession.setActionHandler("previoustrack", hasQueue ? () => previous() : null);
  }, [next, previous, track]);

  useEffect(() => {
    rateRef.current = rate;
  }, [rate]);

  /** Plays a single track (ends a running queue unless the track is part of it). */
  const play = useCallback((item: Track) => {
    const position = queueRef.current.tracks.findIndex((entry) => entry.url === item.url);
    if (position >= 0) {
      queueRef.current = { ...queueRef.current, index: position };
      setQueueIndex(position);
    } else {
      queueRef.current = { tracks: [], index: 0 };
      setQueue([]);
      setQueueIndex(0);
    }
    load(item);
  }, [load]);

  const toggle = useCallback(() => {
    const audio = audioRef.current;
    if (!audio || !track) return;
    if (audio.paused) {
      void audio.play().catch(() => undefined);
    } else {
      audio.pause();
    }
  }, [track]);

  const seekBy = useCallback((seconds: number) => {
    const audio = audioRef.current;
    if (!audio) return;
    const max = Number.isFinite(audio.duration) ? audio.duration : audio.currentTime + seconds;
    audio.currentTime = Math.min(Math.max(0, audio.currentTime + seconds), max);
  }, []);

  const setRate = useCallback((value: number) => {
    setRateState(value);
    if (audioRef.current) audioRef.current.playbackRate = value;
  }, []);

  const setLoop = useCallback((value: boolean) => {
    setLoopState(value);
    if (audioRef.current) audioRef.current.loop = value;
  }, []);

  const close = useCallback(() => {
    audioRef.current?.pause();
    setTrack(null);
    queueRef.current = { tracks: [], index: 0 };
    setQueue([]);
    setAbLoop({ a: null, b: null });
  }, [setAbLoop]);

  const value = useMemo(() => ({
    track, playing, rate, loop, abLoop, setAbLoop, queue, queueIndex, playQueue, next, previous, audioRef, play, toggle, seekBy, setRate, setLoop, close,
  }), [abLoop, close, loop, next, play, playQueue, playing, previous, queue, queueIndex, rate, seekBy, setAbLoop, setLoop, setRate, toggle, track]);

  return (
    <PlayerContext.Provider value={value}>
      {children}
      <audio ref={audioRef} preload="metadata" className="hidden" />
    </PlayerContext.Provider>
  );
}

export function usePlayer(): PlayerContextValue {
  const context = useContext(PlayerContext);
  if (!context) {
    throw new Error(t("usePlayer must be used inside <PlayerProvider>"));
  }
  return context;
}
