"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { CheckCircle2, CircleAlert, MapPin } from "lucide-react";
import { RsvpButtons } from "@/components/calendar/event-bits";
import { Button, ButtonLink } from "@/components/ui/button";
import { BrandMark } from "@/components/ui/display";
import { Input } from "@/components/ui/form";
import type { AvailabilityStatus } from "@/lib/client/types";
import { intlLocale, t } from "@/lib/i18n";

type LinkEvent = { title: string; kind: string; startsAt: string; venueLabel: string | null; bandName: string; timezone: string };

export function RsvpLinkScreen({ token, requested, event, initialStatus, initialNote }: {
  token: string;
  requested: AvailabilityStatus | null;
  event: LinkEvent | null;
  initialStatus: AvailabilityStatus | null;
  initialNote: string;
}) {
  const [status, setStatus] = useState<AvailabilityStatus | null>(initialStatus);
  const [note, setNote] = useState(initialNote);
  const [saved, setSaved] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const sent = useRef(false);

  const answer = useCallback(async (next: AvailabilityStatus, text?: string) => {
    setError(null);
    try {
      const response = await fetch(`/api/rsvp/${encodeURIComponent(token)}`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ status: next, ...(text === undefined ? {} : { note: text }) }),
      });
      const body = (await response.json().catch(() => ({}))) as { error?: string };
      if (!response.ok) throw new Error(body.error);
      setStatus(next);
      setSaved(true);
    } catch (failure) {
      setError((failure instanceof Error && failure.message && t(failure.message)) || t("Keine Verbindung zum Server. Bist du offline?"));
    }
  }, [token]);

  // The button in the mail already was the answer – store it once the page runs in a real browser.
  useEffect(() => {
    if (!event || !requested || sent.current) return;
    sent.current = true;
    void answer(requested);
  }, [answer, event, requested]);

  return (
    <main className="pt-safe flex min-h-dvh items-center justify-center px-5 py-10">
      <div className="w-full max-w-md">
        <div className="mb-8 flex items-center gap-2.5">
          <BrandMark className="size-9 rounded-xl" />
          <span className="text-lg font-semibold tracking-tight">{t("Bandival")}</span>
        </div>
        {!event ? (
          <>
            <h1 className="text-2xl font-semibold tracking-tight">{t("Link ungültig")}</h1>
            <p className="mt-2 text-sm text-muted">{t("Der Termin ist vorbei, abgesagt oder der Link ist abgelaufen.")}</p>
            <ButtonLink href="/app/calendar" variant="primary" className="mt-5 w-full">{t("Zum Kalender")}</ButtonLink>
          </>
        ) : (
          <>
            <p className="text-sm text-muted">{event.bandName}</p>
            <h1 className="text-2xl font-semibold tracking-tight">{event.title}</h1>
            <p className="mt-1.5 text-sm text-muted">
              {new Date(event.startsAt).toLocaleString(intlLocale(), { timeZone: event.timezone, weekday: "long", day: "numeric", month: "long", hour: "2-digit", minute: "2-digit" })}
            </p>
            {event.venueLabel ? <p className="mt-1 flex items-center gap-1 text-sm text-muted"><MapPin className="size-3.5" />{event.venueLabel}</p> : null}
            <div className="mt-6"><RsvpButtons value={status} derived onChange={(next) => { if (next) void answer(next); }} /></div>
            <form
              className="mt-4 flex gap-2"
              onSubmit={(submitEvent) => {
                submitEvent.preventDefault();
                if (status) void answer(status, note.trim());
              }}
            >
              <Input value={note} onChange={(changeEvent) => { setNote(changeEvent.target.value); setSaved(false); }} maxLength={300} placeholder={t("Notiz an die Band, z. B. „komme 30 Min. später“")} aria-label={t("Notiz an die Band")} />
              <Button type="submit" disabled={!status}>{t("Speichern")}</Button>
            </form>
            <div className="mt-4 min-h-6 text-sm" aria-live="polite">
              {error ? <p className="flex items-center gap-2 text-danger"><CircleAlert className="size-4 shrink-0" />{error}</p>
                : saved ? <p className="flex items-center gap-2 text-success"><CheckCircle2 className="size-4 shrink-0" />{t("Antwort gespeichert")}</p> : null}
            </div>
            <ButtonLink href="/app/calendar" variant="ghost" className="mt-4 w-full">{t("In Bandival öffnen")}</ButtonLink>
          </>
        )}
      </div>
    </main>
  );
}
