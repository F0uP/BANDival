"use client";

import { useEffect, useRef, useState } from "react";
import { t } from "@/lib/i18n";

/** Renders MusicXML (incl. compressed .mxl) with OpenSheetMusicDisplay. Loaded lazily. */
export function SheetMusic({ url }: { url: string }) {
  const containerRef = useRef<HTMLDivElement>(null);
  // Belongs to one URL: switching to another file shows the loading hint again instead of an old error.
  const [result, setResult] = useState<{ url: string; failed: boolean } | null>(null);
  const current = result?.url === url ? result : null;

  useEffect(() => {
    let cancelled = false;
    const container = containerRef.current;
    if (!url || !container) return;

    // The OSMD instance registers a window resize listener (autoResize) – it must be torn down on every URL change.
    let destroy: (() => void) | null = null;
    void (async () => {
      try {
        const [{ OpenSheetMusicDisplay }, response] = await Promise.all([import("opensheetmusicdisplay"), fetch(url, { credentials: "same-origin" })]);
        if (!response.ok) throw new Error(t("download failed"));
        const file = await response.blob();
        if (cancelled) return;
        const osmd = new OpenSheetMusicDisplay(container, { autoResize: true, drawingParameters: "compacttight", drawTitle: true });
        destroy = () => osmd.destroy();
        // OSMD tells plain and zipped MusicXML apart by the content.
        await osmd.load(file);
        if (cancelled) return;
        osmd.render();
        setResult({ url, failed: false });
      } catch {
        // Destroying the instance rejects a load in progress – not an error for the user.
        if (!cancelled) setResult({ url, failed: true });
      }
    })();

    return () => {
      cancelled = true;
      destroy?.();
    };
  }, [url]);

  return (
    <div>
      {url && !current ? <p role="status" className="py-6 text-center text-sm text-muted">{t("Noten werden geladen …")}</p> : null}
      {current?.failed ? <p className="text-sm text-danger">{t("Die Noten konnten nicht dargestellt werden. Ist die Datei gültiges MusicXML?")}</p> : null}
      <div ref={containerRef} className="sheet-music overflow-x-auto rounded-xl bg-white" />
    </div>
  );
}
