"use client";

import { useState } from "react";
import useSWR from "swr";
import { MailCheck, RefreshCw, Server } from "lucide-react";
import { api, errorMessage } from "@/lib/client/api";
import { cn } from "@/lib/client/cn";
import { useSession } from "@/components/providers/session";
import { Button } from "@/components/ui/button";
import { Card, CardHeader, Skeleton } from "@/components/ui/display";
import { useToast } from "@/components/ui/feedback";
import { t, translatable } from "@/lib/i18n";

type Check = { id: string; state: "ok" | "warning" | "error" | "off"; detail: string | null };
type Status = { version: string; checks: Check[]; counts: { users: number; bands: number; songs: number; pendingAudio: number; failedAudio: number } };

const LABEL: Record<string, string> = translatable({
  database: "Datenbank", scheduler: "Hintergrundjobs (letzter Lauf)", https: "HTTPS & öffentliche Adresse", mail: "Mailversand (SMTP)", push: "Web Push (Geräte)",
  ffmpeg: "Audio-Umwandlung (ffmpeg)", uploads: "Speicher für Uploads (frei)", backups: "Speicher für Backups (frei)", ai: "KI-Anbieter", stems: "Spurtrennung",
});
/** What to do when a check is not green. */
const HINT: Record<string, string> = translatable({
  scheduler: "Erinnerungen und Backups laufen nicht – Container neu starten und das Log prüfen.",
  https: "APP_BASE_URL auf die https-Adresse setzen – sonst funktionieren Push, Passkeys und Links in Mails nicht.",
  mail: "Ohne SMTP gibt es keine Einladungen, Passwort-Resets und Erinnerungen per Mail.",
  ffmpeg: "Aufnahmen werden nicht umgewandelt und nicht analysiert.",
  uploads: "Wenig freier Speicher oder kein Schreibzugriff.",
  backups: "Wenig freier Speicher oder kein Schreibzugriff.",
  stems: "Der Dienst antwortet nicht (STEM_SEPARATION_URL).",
});
const DOT = { ok: "bg-success", warning: "bg-warning", error: "bg-danger", off: "bg-fg/20" };

/** Self-test of the installation – only rendered for instance administrators. */
export function ServerStatusCard() {
  const { me } = useSession();
  const { data, error, isValidating, mutate } = useSWR<Status>(me?.instanceAdmin ? "/api/admin/status" : null, { revalidateOnFocus: false });
  const [sending, setSending] = useState(false);
  const toast = useToast();
  if (!me?.instanceAdmin) return null;

  const testMail = async () => {
    setSending(true);
    try {
      const { to } = await api.post<{ to: string }>("/api/admin/status");
      toast.success(t("Testmail an {0} verschickt.", { 0: to }));
    } catch (failure) {
      toast.error(errorMessage(failure));
    } finally {
      setSending(false);
    }
  };

  return (
    <Card>
      <CardHeader
        title={t("Server")}
        icon={<Server />}
        description={data ? t("Version {0} · {1} Accounts · {2} Bands · {3} Songs", { 0: data.version, 1: data.counts.users, 2: data.counts.bands, 3: data.counts.songs }) : undefined}
        action={<Button size="icon-sm" variant="ghost" aria-label={t("Aktualisieren")} onClick={() => void mutate()}><RefreshCw className={cn(isValidating && "animate-spin")} /></Button>}
      />
      {error ? <p className="text-sm text-danger">{errorMessage(error)}</p> : !data ? <Skeleton className="h-48" /> : (
        <ul className="divide-y divide-border">
          {data.checks.map((check) => (
            <li key={check.id} className="flex items-start gap-3 py-2.5 text-sm">
              <span className={cn("mt-1.5 size-2 shrink-0 rounded-full", DOT[check.state])} />
              <div className="min-w-0 flex-1">
                <div className="flex justify-between gap-3">
                  <span>{LABEL[check.id] ?? check.id}</span>
                  <span className="truncate text-right text-muted">{check.state === "off" ? t("nicht eingerichtet") : check.detail ?? (check.state === "ok" ? t("in Ordnung") : t("Fehler"))}</span>
                </div>
                {check.state === "warning" || check.state === "error" || (check.state === "off" && check.id === "mail") ? <p className="mt-0.5 text-xs text-muted">{HINT[check.id]}</p> : null}
              </div>
            </li>
          ))}
          {data.counts.failedAudio ? <li className="py-2.5 text-sm text-muted">{t("{0} Aufnahmen konnten nicht umgewandelt werden.", { 0: data.counts.failedAudio })}</li> : null}
        </ul>
      )}
      <Button className="mt-4" size="sm" icon={<MailCheck />} loading={sending} onClick={() => void testMail()}>{t("Testmail an mich senden")}</Button>
    </Card>
  );
}
