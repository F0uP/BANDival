"use client";

import { useEffect, useSyncExternalStore } from "react";
import type { BandEvent, Setlist } from "@/lib/client/types";
import { activeServiceWorker, cachePagesForOffline } from "@/components/sw-register";

/*
 * Offline copies of setlists: everything the stage mode needs (pages, lead sheets, parts, notation, notes).
 * Loaded when the stage mode is opened and automatically for events within the next 72 hours.
 */

const KEY = "bandival.offline.v1";
const EVENT = "bandival:offline-ready";
const MAX_AGE_MS = 12 * 3_600_000;
const HORIZON_MS = 72 * 3_600_000;

type Entry = { at: number; version: string };

function read(): Record<string, Entry> {
  try {
    return JSON.parse(localStorage.getItem(KEY) ?? "{}") as Record<string, Entry>;
  } catch {
    return {};
  }
}

function write(entries: Record<string, Entry>) {
  try {
    localStorage.setItem(KEY, JSON.stringify(entries));
  } catch {
    /* storage unavailable */
  }
  window.dispatchEvent(new Event(EVENT));
}

async function load(url: string): Promise<Response> {
  const response = await fetch(url, { credentials: "same-origin" });
  if (!response.ok) throw new Error(`${response.status} ${url}`);
  return response;
}

/**
 * Stores a setlist for offline use through the service worker. Resolves to true only when EVERY part was stored –
 * the "offline gespeichert" hint must be reliable on stage.
 */
export async function preloadSetlist(setlistId: string): Promise<boolean> {
  try {
    // Without a controlling service worker (very first visit) the requests below would not be stored.
    if (!(await activeServiceWorker())) return false;
    const { setlist } = (await (await load(`/api/setlists/${setlistId}`)).json()) as { setlist: Setlist };
    const songIds = [...new Set(setlist.items.map((item) => item.song.id))];
    // A few requests at a time – a set has 20–40 songs, the phone may be on a slow mobile network.
    const urls = songIds.flatMap((id) => [`/api/songs/${id}`, `/api/songs/${id}/parts`, `/api/songs/${id}/scores`]);
    for (let index = 0; index < urls.length; index += 6) await Promise.all(urls.slice(index, index + 6).map(load));
    // Rehearsal notes are not available to guests – optional.
    await load(`/api/setlists/${setlistId}/rehearsal`).catch(() => undefined);
    const stored = await cachePagesForOffline([`/app/setlists/${setlistId}/stage`, `/app/setlists/${setlistId}`, "/app/setlists", "/app"]);
    if (!stored) return false;
    write({ ...read(), [setlistId]: { at: Date.now(), version: setlist.updatedAt } });
    return true;
  } catch {
    return false;
  }
}

/** When a setlist was completely stored for offline use on this device (ms), or null. */
export function useOfflineReadyAt(setlistId: string | null): number | null {
  return useSyncExternalStore(
    (callback) => {
      window.addEventListener(EVENT, callback);
      window.addEventListener("storage", callback);
      return () => {
        window.removeEventListener(EVENT, callback);
        window.removeEventListener("storage", callback);
      };
    },
    () => (setlistId ? read()[setlistId]?.at ?? null : null),
    () => null,
  );
}

/** Forgets the hints (the cached data itself is cleared by the service worker on logout). */
export function clearOfflineHints() {
  try {
    localStorage.removeItem(KEY);
  } catch {
    /* ignore */
  }
}

/** Loads the setlists of upcoming events (72 h, not declined) in the background – on start and when the app is reopened. */
export function useAutoOfflinePreload(bandId: string | null) {
  useEffect(() => {
    if (!bandId || typeof navigator === "undefined" || !("serviceWorker" in navigator)) return;
    let running = false;
    let cancelled = false;
    const run = async () => {
      const connection = (navigator as Navigator & { connection?: { saveData?: boolean } }).connection;
      if (running || document.visibilityState !== "visible" || !navigator.onLine || connection?.saveData) return;
      running = true;
      try {
        const now = Date.now();
        const params = new URLSearchParams({ bandId, from: new Date(now - 6 * 3_600_000).toISOString(), to: new Date(now + HORIZON_MS).toISOString() });
        const { events } = (await (await load(`/api/events?${params}`)).json()) as { events: BandEvent[] };
        const known = read();
        const wanted = new Set(events
          .filter((event) => event.setlistId && event.status !== "cancelled" && event.availability.mine.status !== "unavailable")
          .map((event) => event.setlistId as string));
        for (const setlistId of wanted) {
          if (cancelled) return;
          if ((known[setlistId]?.at ?? 0) < now - MAX_AGE_MS) await preloadSetlist(setlistId);
        }
      } catch {
        // offline or logged out – next time
      } finally {
        running = false;
      }
    };
    // Not during the first paint; every other request is more important.
    const timer = window.setTimeout(() => void run(), 8_000);
    const onVisible = () => void run();
    document.addEventListener("visibilitychange", onVisible);
    return () => {
      cancelled = true;
      window.clearTimeout(timer);
      document.removeEventListener("visibilitychange", onVisible);
    };
  }, [bandId]);
}
