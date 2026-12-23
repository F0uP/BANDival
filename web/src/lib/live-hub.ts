/**
 * In-memory pub/sub for live stage sync (one Bandival server process).
 * A leader publishes the current song + metronome; followers receive it via Server-Sent Events.
 */

export type LiveState = {
  index: number;
  songId: string | null;
  leaderId: string;
  leaderName: string;
  /** Device (browser tab / app instance) that runs the click – the same person can follow on a second device. */
  leaderDevice?: string | null;
  metronome: { running: boolean; bpm: number; beatsPerBar: number; beatUnit: number; countInBars: number; gridStartEpochMs: number } | null;
  message: string | null;
  updatedAt: number;
};

type Subscriber = { userId: string; displayName: string; deviceId?: string | null; send: (event: string, data: unknown) => void };

/** How long a leader may be disconnected (reload, network hiccup) before its click is stopped for everybody. */
const LEADER_GRACE_MS = 15_000;

type Room = { state: LiveState | null; subscribers: Set<Subscriber> };

const globalForHub = globalThis as unknown as { bandivalLiveRooms?: Map<string, Room> };
const rooms = globalForHub.bandivalLiveRooms ?? new Map<string, Room>();
globalForHub.bandivalLiveRooms = rooms;

function room(setlistId: string): Room {
  let entry = rooms.get(setlistId);
  if (!entry) {
    entry = { state: null, subscribers: new Set() };
    rooms.set(setlistId, entry);
  }
  return entry;
}

function presence(entry: Room) {
  const unique = new Map<string, string>();
  entry.subscribers.forEach((subscriber) => unique.set(subscriber.userId, subscriber.displayName));
  return Array.from(unique, ([userId, displayName]) => ({ userId, displayName }));
}

export function subscribe(setlistId: string, subscriber: Subscriber): () => void {
  const entry = room(setlistId);
  entry.subscribers.add(subscriber);
  subscriber.send("hello", { serverTime: Date.now(), state: entry.state });
  const people = presence(entry);
  entry.subscribers.forEach((other) => other.send("presence", people));
  return () => {
    entry.subscribers.delete(subscriber);
    // The leading device went away (left the live mode, closed the tab, empty battery): stop its click for the
    // followers unless it comes back within the grace period – otherwise everybody keeps a "ghost click".
    const leaderDevice = entry.state?.leaderDevice;
    if (leaderDevice && leaderDevice === subscriber.deviceId) {
      setTimeout(() => {
        const current = rooms.get(setlistId);
        const back = current && Array.from(current.subscribers).some((other) => other.deviceId === leaderDevice);
        if (current?.state && !back && current.state.leaderDevice === leaderDevice) {
          // Leaderless: the next device that changes the song (or starts a click) leads.
          publish(setlistId, { ...current.state, metronome: null, leaderDevice: null, updatedAt: Date.now() });
        }
      }, LEADER_GRACE_MS).unref?.();
    }
    if (entry.subscribers.size === 0) {
      // Keep the last state for a while so reconnecting devices pick it up.
      setTimeout(() => {
        const current = rooms.get(setlistId);
        if (current && current.subscribers.size === 0) rooms.delete(setlistId);
      }, 10 * 60_000).unref?.();
    } else {
      const remaining = presence(entry);
      entry.subscribers.forEach((other) => other.send("presence", remaining));
    }
  };
}

export function publish(setlistId: string, state: LiveState | null): void {
  const entry = room(setlistId);
  entry.state = state;
  entry.subscribers.forEach((subscriber) => subscriber.send("state", state));
}

export function currentState(setlistId: string): LiveState | null {
  return rooms.get(setlistId)?.state ?? null;
}
