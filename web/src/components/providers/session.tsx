"use client";

import { createContext, useCallback, useContext, useEffect, useMemo, useSyncExternalStore, type ReactNode } from "react";
import useSWR from "swr";
import { api, ApiError } from "@/lib/client/api";
import { pendingOutboxCount, setOutboxOwner } from "@/lib/client/sync";
import { disablePush } from "@/lib/client/push";
import type { BandSummary, Me } from "@/lib/client/types";
import { roleCan, type BandAction } from "@/lib/permissions";
import { clearServiceWorkerData } from "@/components/sw-register";
import { t } from "@/lib/i18n";
import { clearDeviceDrafts } from "@/lib/client/drafts";
import { clearOfflineHints } from "@/lib/client/offline-preload";

const BAND_KEY = "bandival.bandId";

type SessionContextValue = {
  me: Me | null;
  isLoading: boolean;
  error: unknown;
  band: BandSummary | null;
  bandId: string | null;
  setBandId: (bandId: string) => void;
  can: (action: BandAction) => boolean;
  refresh: () => Promise<unknown>;
  logout: () => Promise<void>;
};

const SessionContext = createContext<SessionContextValue | null>(null);

/* Active band id lives in localStorage and is shared between tabs. */
const listeners = new Set<() => void>();
function subscribeBand(callback: () => void) {
  listeners.add(callback);
  const onStorage = (event: StorageEvent) => {
    if (event.key === BAND_KEY) callback();
  };
  window.addEventListener("storage", onStorage);
  return () => {
    listeners.delete(callback);
    window.removeEventListener("storage", onStorage);
  };
}
function readStoredBand(): string | null {
  try {
    return window.localStorage.getItem(BAND_KEY);
  } catch {
    return null;
  }
}
function writeStoredBand(bandId: string) {
  try {
    window.localStorage.setItem(BAND_KEY, bandId);
  } catch {
    // ignore (private mode)
  }
  listeners.forEach((listener) => listener());
}

export function SessionProvider({ children }: { children: ReactNode }) {
  const { data, error, isLoading, mutate } = useSWR<{ user: Me }>("/api/auth/me", {
    revalidateOnFocus: true,
    shouldRetryOnError: false,
  });
  const storedBandId = useSyncExternalStore(subscribeBand, readStoredBand, () => null);

  const me = data?.user ?? null;
  const band = useMemo(() => {
    if (!me || me.bands.length === 0) return null;
    return me.bands.find((entry) => entry.id === storedBandId)
      ?? me.bands.find((entry) => entry.id === me.defaultBandId)
      ?? me.bands[0];
  }, [me, storedBandId]);

  const setBandId = useCallback((bandId: string) => writeStoredBand(bandId), []);

  // Offline changes belong to the account that made them.
  const userId = me?.userId ?? null;
  useEffect(() => {
    setOutboxOwner(userId);
  }, [userId]);

  const logout = useCallback(async () => {
    const pending = pendingOutboxCount();
    if (pending > 0 && !window.confirm(t("{0} Offline-Änderungen sind noch nicht synchronisiert und gehen beim Abmelden verloren. Trotzdem abmelden?", { 0: pending }))) {
      return;
    }
    // This device must not keep receiving the account's notifications (shared phones/tablets).
    await disablePush().catch(() => undefined);
    try {
      await api.post("/api/auth/logout");
    } catch (error) {
      if (error instanceof ApiError && error.status === 0) {
        // The session cookie is httpOnly – without a connection the server session would stay valid.
        window.alert(t("Keine Verbindung: Abmelden ist erst wieder online möglich."));
        return;
      }
    }
    try {
      localStorage.removeItem("bandival.outbox.v1");
    } catch {
      /* ignore */
    }
    clearServiceWorkerData();
    clearOfflineHints();
    clearDeviceDrafts();
    // eslint-disable-next-line @next/next/no-location-assign-relative-destination -- full reload drops every cached client state on logout
    window.location.href = "/login";
  }, []);

  const value = useMemo<SessionContextValue>(() => ({
    me,
    isLoading,
    error,
    band,
    bandId: band?.id ?? null,
    setBandId,
    can: (action) => roleCan(band?.role, action),
    refresh: () => mutate(),
    logout,
  }), [band, error, isLoading, logout, me, mutate, setBandId]);

  return <SessionContext.Provider value={value}>{children}</SessionContext.Provider>;
}

export function useSession(): SessionContextValue {
  const context = useContext(SessionContext);
  if (!context) {
    throw new Error(t("useSession must be used inside <SessionProvider>"));
  }
  return context;
}
