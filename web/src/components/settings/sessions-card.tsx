"use client";

import useSWR from "swr";
import { Laptop, Smartphone } from "lucide-react";
import { api, errorMessage } from "@/lib/client/api";
import { formatRelative } from "@/lib/client/format";
import { Button } from "@/components/ui/button";
import { Badge } from "@/components/ui/display";
import { useToast } from "@/components/ui/feedback";
import { t } from "@/lib/i18n";

type SessionRow = { id: string; userAgent: string | null; ipAddress: string | null; lastActivityAt: string; createdAt: string; current: boolean };

/** "Firefox · Windows", "Bandival-App · Android" … from the user agent. */
function deviceName(userAgent: string | null): { label: string; mobile: boolean } {
  const ua = userAgent ?? "";
  const system = /Android/.test(ua) ? "Android" : /iPhone|iPad|iPod/.test(ua) ? "iOS" : /Windows/.test(ua) ? "Windows" : /Mac OS X/.test(ua) ? "macOS" : /Linux/.test(ua) ? "Linux" : "";
  const browser = /okhttp|Bandival/i.test(ua) ? t("Bandival-App") : /Edg\//.test(ua) ? "Edge" : /Firefox|FxiOS/.test(ua) ? "Firefox" : /OPR\//.test(ua) ? "Opera" : /Chrome|CriOS/.test(ua) ? "Chrome" : /Safari/.test(ua) ? "Safari" : "";
  return { label: [browser, system].filter(Boolean).join(" · ") || t("Unbekanntes Gerät"), mobile: system === "Android" || system === "iOS" || /okhttp/i.test(ua) };
}

export function SessionsCard() {
  const { data, mutate } = useSWR<{ sessions: SessionRow[] }>("/api/account/sessions");
  const toast = useToast();
  const sessions = data?.sessions ?? [];

  const revoke = async (body: { sessionId: string } | { others: true }) => {
    try {
      await api.delete("/api/account/sessions", body);
      await mutate();
      toast.success(t("Abgemeldet."));
    } catch (error) {
      toast.error(errorMessage(error));
    }
  };

  return (
    <div>
      <div className="mb-3 flex items-center justify-between gap-3">
        <div>
          <p className="text-sm font-medium">{t("Angemeldete Geräte")}</p>
          <p className="text-xs text-muted">{t("Handy verloren oder am fremden Rechner angemeldet? Hier meldest du es ab.")}</p>
        </div>
        {sessions.length > 1 ? <Button size="sm" onClick={() => void revoke({ others: true })}>{t("Alle anderen abmelden")}</Button> : null}
      </div>
      <ul className="divide-y divide-border rounded-xl border border-border">
        {sessions.map((session) => {
          const device = deviceName(session.userAgent);
          return (
            <li key={session.id} className="flex items-center gap-3 px-3 py-2.5 text-sm">
              {device.mobile ? <Smartphone className="size-4 shrink-0 text-muted" /> : <Laptop className="size-4 shrink-0 text-muted" />}
              <div className="min-w-0 flex-1">
                <p className="truncate">{device.label}</p>
                <p className="truncate text-xs text-muted">{t("zuletzt aktiv {0}", { 0: formatRelative(session.lastActivityAt) })}{session.ipAddress ? ` · ${session.ipAddress}` : ""}</p>
              </div>
              {session.current ? <Badge tone="success">{t("dieses Gerät")}</Badge> : <Button size="sm" variant="ghost" onClick={() => void revoke({ sessionId: session.id })}>{t("Abmelden")}</Button>}
            </li>
          );
        })}
      </ul>
    </div>
  );
}
