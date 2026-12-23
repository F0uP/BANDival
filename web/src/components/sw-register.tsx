"use client";

import { useEffect } from "react";

export function ServiceWorkerRegister() {
  useEffect(() => {
    if (!("serviceWorker" in navigator) || process.env.NODE_ENV !== "production") {
      return;
    }

    void navigator.serviceWorker.register("/sw.js", { scope: "/" }).then((registration) => {
      // Activate updated workers immediately so users never run a stale app shell.
      registration.addEventListener("updatefound", () => {
        const worker = registration.installing;
        worker?.addEventListener("statechange", () => {
          if (worker.state === "installed" && navigator.serviceWorker.controller) {
            worker.postMessage({ type: "SKIP_WAITING" });
          }
        });
      });
    }).catch(() => undefined);
  }, []);

  return null;
}

/** Removes cached API responses (e.g. on logout) so the next user never sees old data. */
export function clearServiceWorkerData(): void {
  if (typeof navigator !== "undefined" && navigator.serviceWorker?.controller) {
    navigator.serviceWorker.controller.postMessage({ type: "CLEAR_DATA" });
  }
}

/** The active service worker – waits for the first installation; null without one (development, private mode). */
export async function activeServiceWorker(timeoutMs = 15_000): Promise<ServiceWorker | null> {
  if (typeof navigator === "undefined" || !("serviceWorker" in navigator)) return null;
  const end = Date.now() + timeoutMs;
  while (!navigator.serviceWorker.controller && Date.now() < end) await new Promise((resolve) => setTimeout(resolve, 250));
  return navigator.serviceWorker.controller;
}

/** Asks the service worker to store complete pages for offline use. Resolves to true when every page was stored. */
export async function cachePagesForOffline(urls: string[]): Promise<boolean> {
  const controller = await activeServiceWorker();
  if (!controller || urls.length === 0) return false;
  return new Promise((resolve) => {
    const channel = new MessageChannel();
    const timer = window.setTimeout(() => resolve(false), 60_000);
    channel.port1.onmessage = (event) => {
      window.clearTimeout(timer);
      resolve(Boolean((event.data as { ok?: boolean } | null)?.ok));
    };
    controller.postMessage({ type: "CACHE_PAGES", urls }, [channel.port2]);
  });
}
