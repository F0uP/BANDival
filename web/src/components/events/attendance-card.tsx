"use client";

import { useState } from "react";
import { useRouter } from "next/navigation";
import useSWR from "swr";
import { BellRing, Copy, Pencil } from "lucide-react";
import { api, errorMessage } from "@/lib/client/api";
import { cn } from "@/lib/client/cn";
import { useMembers } from "@/lib/client/hooks";
import { useRevalidate } from "@/lib/client/mutations";
import type { AvailabilityStatus, BandEvent } from "@/lib/client/types";
import { dateKeyInZone, timeInZone } from "@/lib/dates";
import { AttendanceBar, AttendanceText, RsvpButtons, SourceHint, STATUS_DOT } from "@/components/calendar/event-bits";
import { EventDialog, type EventDraft } from "@/components/calendar/event-dialog";
import { useSession } from "@/components/providers/session";
import { Button } from "@/components/ui/button";
import { Avatar, Card, Skeleton } from "@/components/ui/display";
import { Input } from "@/components/ui/form";
import { useToast } from "@/components/ui/feedback";
import { t } from "@/lib/i18n";

const ORDER: Record<string, number> = { none: 0, unavailable: 1, maybe: 2, available: 3 };

/** Answer, note, "who is coming?" and organizer actions – the first thing on every event page. */
export function AttendanceCard({ eventId, onChanged }: { eventId: string; onChanged: () => void }) {
  const { data, mutate } = useSWR<{ event: BandEvent }>(`/api/events/${eventId}`);
  const { band, can } = useSession();
  const event = data?.event;
  const members = useMembers(event?.bandId ?? null);
  const revalidate = useRevalidate();
  const router = useRouter();
  const toast = useToast();
  const [note, setNote] = useState<string | null>(null);
  const [reminding, setReminding] = useState(false);
  const [openedAt] = useState(() => Date.now());
  const [dialog, setDialog] = useState<{ event: BandEvent | null; draft: EventDraft | null } | null>(null);

  if (!event) return <Skeleton className="mb-6 h-36 rounded-[18px]" />;
  const { mine, summary } = event.availability;
  const past = new Date(event.startsAt).getTime() < openedAt;
  const manage = can("events.manage");
  const storedNote = mine.note ?? "";

  const answer = async (status: AvailabilityStatus | null, text?: string) => {
    try {
      await api.put(`/api/events/${eventId}/availability`, { status, ...(text === undefined ? {} : { note: text.trim() || null }) });
      await mutate();
      setNote(null);
      void revalidate("/api/events?", "/api/calendar/overview");
    } catch (error) {
      toast.error(errorMessage(error));
    }
  };

  const remind = async () => {
    setReminding(true);
    try {
      const { reminded } = await api.post<{ reminded: number }>(`/api/events/${eventId}/remind`);
      toast.success(reminded === 1 ? t("1 Person erinnert.") : t("{0} Personen erinnert.", { 0: reminded }));
    } catch (error) {
      toast.error(errorMessage(error));
    } finally {
      setReminding(false);
    }
  };

  const zone = band?.timezone ?? "Europe/Berlin";
  const duplicate = () => setDialog({
    event: null,
    draft: {
      kind: event.kind,
      title: event.title,
      venue: event.venueLabel ?? undefined,
      notes: event.notes ?? undefined,
      setlistId: event.setlistId ?? undefined,
      date: dateKeyInZone(new Date(new Date(event.startsAt).getTime() + 7 * 86_400_000), zone),
      start: timeInZone(new Date(event.startsAt), zone),
      end: event.endsAt ? timeInZone(new Date(event.endsAt), zone) : undefined,
    },
  });

  const people = [...event.availability.members].sort((a, b) => ORDER[a.status ?? "none"] - ORDER[b.status ?? "none"]);
  const personOf = (userId: string) => members.data?.members.find((member) => member.userId === userId);

  return (
    <Card className="mb-6">
      <div className="flex flex-col gap-4 sm:flex-row sm:items-start sm:justify-between">
        {event.status === "cancelled" ? <p className="text-sm font-medium text-danger">{t("Dieser Termin ist abgesagt.")}</p> : (
          <div className="min-w-0 flex-1 space-y-3">
            <div className="flex flex-wrap items-center gap-3">
              <RsvpButtons value={mine.status} derived={mine.source === "calendar" || mine.source === "day"} disabled={past} onChange={(status) => void answer(status)} />
              {mine.source === "calendar" || mine.source === "day" ? <SourceHint source={mine.source} /> : null}
            </div>
            {!past && mine.source === "event" && mine.status ? (
              <form className="flex max-w-md gap-2" onSubmit={(submitEvent) => { submitEvent.preventDefault(); void answer(mine.status, note ?? storedNote); }}>
                <Input value={note ?? storedNote} onChange={(changeEvent) => setNote(changeEvent.target.value)} maxLength={300} placeholder={t("Notiz an die Band, z. B. „komme 30 Min. später“")} aria-label={t("Notiz an die Band")} className="h-9" />
                {note !== null && note.trim() !== storedNote ? <Button type="submit" size="sm">{t("Speichern")}</Button> : null}
              </form>
            ) : null}
          </div>
        )}
        {manage ? (
          <div className="flex flex-wrap gap-2">
            {!past && event.status !== "cancelled" && summary.unknown > 0 ? (
              <Button size="sm" icon={<BellRing />} loading={reminding} onClick={() => void remind()}>{t("Fehlende erinnern ({0})", { 0: summary.unknown })}</Button>
            ) : null}
            <Button size="sm" variant="ghost" icon={<Pencil />} onClick={() => setDialog({ event, draft: null })}>{t("Bearbeiten")}</Button>
            <Button size="sm" variant="ghost" icon={<Copy />} onClick={duplicate}>{t("Duplizieren")}</Button>
          </div>
        ) : null}
      </div>
      <div className="mt-5 border-t border-border pt-4">
        <div className="flex items-center gap-3"><AttendanceBar summary={summary} className="max-w-32" /><AttendanceText summary={summary} /></div>
        <ul className="mt-3 grid gap-x-6 gap-y-2 sm:grid-cols-2 lg:grid-cols-3">
          {people.map((entry) => {
            const person = personOf(entry.userId);
            return (
              <li key={entry.userId} className="flex min-w-0 items-start gap-2.5 text-sm">
                <span className="relative mt-0.5 shrink-0">
                  <Avatar name={person?.user.displayName} src={person?.user.avatarUrl} size="xs" />
                  <span className={cn("absolute -bottom-0.5 -right-0.5 size-2.5 rounded-full border-2 border-surface", entry.status ? STATUS_DOT[entry.status] : "bg-surface-3")} />
                </span>
                <span className="min-w-0">
                  <span className={cn("block truncate", !entry.status && "text-muted")}>{person?.user.displayName ?? "…"}{person?.instrumentPrimary ? <span className="text-xs text-subtle"> · {person.instrumentPrimary}</span> : null}</span>
                  {entry.note ? <span className="block text-xs text-muted">„{entry.note}“</span> : null}
                </span>
              </li>
            );
          })}
        </ul>
      </div>
      <EventDialog
        open={dialog !== null}
        event={dialog?.event ?? null}
        draft={dialog?.draft ?? null}
        onClose={() => { setDialog(null); void mutate(); onChanged(); }}
        onCreated={(id) => router.push(`/app/events/${id}`)}
      />
    </Card>
  );
}
