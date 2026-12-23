/** Unsaved texts survive a crash, a reload or an empty battery (this device only, removed on logout). */

export type StoredDraft<T> = T & { savedAt: number };

const key = (name: string) => `bandival.draft.${name}`;

export function readDraft<T extends object>(name: string): StoredDraft<T> | null {
  if (typeof window === "undefined") return null;
  try {
    const raw = localStorage.getItem(key(name));
    return raw ? (JSON.parse(raw) as StoredDraft<T>) : null;
  } catch {
    return null;
  }
}

export function writeDraft<T extends object>(name: string, draft: T): void {
  try {
    localStorage.setItem(key(name), JSON.stringify({ ...draft, savedAt: Date.now() }));
  } catch {
    /* storage full or unavailable */
  }
}

export function clearDraft(name: string): void {
  try {
    localStorage.removeItem(key(name));
  } catch {
    /* ignore */
  }
}

/** Logout: the next person on a shared device must not see drafts or the stage position of this account. */
export function clearDeviceDrafts(): void {
  try {
    for (const entry of Object.keys(localStorage)) {
      if (entry.startsWith("bandival.draft.") || entry.startsWith("bandival.stage.session.")) localStorage.removeItem(entry);
    }
  } catch {
    /* ignore */
  }
}
