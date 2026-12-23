"use client";

import { useEffect, useState } from "react";
import useSWR from "swr";
import { BookUser, MapPin } from "lucide-react";
import { api, errorMessage } from "@/lib/client/api";
import { EVENT_KIND_LABEL, EVENT_STATUS_LABEL, toDateKey } from "@/lib/client/format";
import { useSetlists } from "@/lib/client/hooks";
import { useRevalidate } from "@/lib/client/mutations";
import type { BandContact, BandEvent, EventKind, EventStatus } from "@/lib/client/types";
import { contactAddress } from "@/components/contacts/contacts-view";
import { Button } from "@/components/ui/button";
import { Dialog } from "@/components/ui/dialog";
import { Field, Input, Select, Switch, Textarea } from "@/components/ui/form";
import { Segmented } from "@/components/ui/navigation";
import { useToast } from "@/components/ui/feedback";
import { useSession } from "@/components/providers/session";
import { t } from "@/lib/i18n";
import { addDaysToKey, dateKeyInZone, timeInZone, zonedTimeToUtc } from "@/lib/dates";

export type EventDraft = { date?: string; start?: string; end?: string; kind?: EventKind; title?: string; venue?: string; notes?: string; setlistId?: string };

type Recurrence = "none" | "weekly" | "biweekly" | "daily";

/** Wall-clock time of an instant in the band's timezone (the server, reminders and the date finder use band time). */
function timeOf(iso: string, zone: string): string {
  return timeInZone(new Date(iso), zone);
}

function defaultTitle(kind: EventKind) {
  return kind === "rehearsal" ? "Probe" : kind === "gig" ? "" : kind === "meeting" ? "Bandmeeting" : "";
}

function EventForm({ event, draft, onClose, onCreated }: { event: BandEvent | null; draft: EventDraft | null; onClose: () => void; onCreated?: (eventId: string) => void }) {
  const { bandId, band, can } = useSession();
  const zone = band?.timezone ?? Intl.DateTimeFormat().resolvedOptions().timeZone;
  const [isPublic, setIsPublic] = useState(false);
  const setlists = useSetlists(bandId);
  const toast = useToast();
  const revalidate = useRevalidate();
  const initialKind = event?.kind ?? draft?.kind ?? "rehearsal";

  const [kind, setKind] = useState<EventKind>(initialKind);
  const [title, setTitle] = useState(event?.title ?? draft?.title ?? defaultTitle(initialKind));
  const [date, setDate] = useState(event ? dateKeyInZone(new Date(event.startsAt), zone) : draft?.date ?? toDateKey(new Date()));
  const [start, setStart] = useState(event ? timeOf(event.startsAt, zone) : draft?.start ?? "19:00");
  const [end, setEnd] = useState(event?.endsAt ? timeOf(event.endsAt, zone) : draft?.end ?? (initialKind === "rehearsal" ? "22:00" : ""));
  const [venue, setVenue] = useState(event?.venueLabel ?? draft?.venue ?? "");
  const [notes, setNotes] = useState(event?.notes ?? draft?.notes ?? "");
  const [status, setStatus] = useState<EventStatus>(event?.status ?? "planned");
  const [setlistId, setSetlistId] = useState(event?.setlistId ?? draft?.setlistId ?? "");
  const [recurrence, setRecurrence] = useState<Recurrence>("none");
  const [count, setCount] = useState("8");
  const [applyToSeries, setApplyToSeries] = useState(false);
  const [saving, setSaving] = useState(false);
  const [venueQuery, setVenueQuery] = useState("");
  const [suggestions, setSuggestions] = useState<string[]>([]);
  // Own venues from the address book come first (they also carry notes like parking and load-in).
  const contacts = useSWR<{ contacts: BandContact[] }>(bandId ? `/api/bands/${bandId}/contacts` : null);
  const [venueContactId, setVenueContactId] = useState<string | null>(event?.venueContactId ?? null);
  const venueNeedle = venueQuery.trim().toLowerCase();
  const venueContacts = venueNeedle.length < 2 ? [] : (contacts.data?.contacts ?? [])
    .filter((contact) => contact.kind === "venue" && `${contact.name} ${contact.city ?? ""}`.toLowerCase().includes(venueNeedle)).slice(0, 4);

  // Address suggestions via OpenStreetMap (debounced; only after typing).
  useEffect(() => {
    const query = venueQuery.trim();
    if (query.length < 4) return;
    const controller = new AbortController();
    const timeout = window.setTimeout(() => {
      // Via the Bandival server (CSP, privacy, Nominatim usage policy).
      fetch(`/api/geocode?q=${encodeURIComponent(query)}`, { signal: controller.signal, credentials: "same-origin" })
        .then((response) => response.json() as Promise<{ results?: Array<{ label: string }> }>)
        .then((data) => setSuggestions((data.results ?? []).map((entry) => entry.label).filter(Boolean)))
        .catch(() => undefined);
    }, 350);
    return () => {
      controller.abort();
      window.clearTimeout(timeout);
    };
  }, [venueQuery]);

  const submit = async () => {
    if (!title.trim() || !date || !start || !bandId) return;
    // Entered in band time (also when the browser is in another timezone, e.g. on tour abroad).
    const startsAt = zonedTimeToUtc(date, start, zone);
    let endsAt: Date | null = end ? zonedTimeToUtc(date, end, zone) : null;
    if (endsAt && endsAt <= startsAt) {
      // Ends after midnight: next calendar day (not +24 h – the night of a DST change has 23 or 25 hours).
      endsAt = zonedTimeToUtc(addDaysToKey(date, 1), end, zone);
    }
    const payload = {
      title: title.trim(),
      kind,
      startsAt: startsAt.toISOString(),
      endsAt: endsAt?.toISOString() ?? null,
      venueLabel: venue.trim() || null,
      notes: notes.trim() || null,
      status,
      setlistId: setlistId || null,
      venueContactId: venue.trim() ? venueContactId : null,
    };

    setSaving(true);
    try {
      if (event) {
        await api.patch(`/api/events/${event.id}`, { ...payload, scope: applyToSeries ? "series" : "single" });
        toast.success(t("Termin gespeichert."));
      } else {
        const recurrenceEveryDays = recurrence === "weekly" ? 7 : recurrence === "biweekly" ? 14 : recurrence === "daily" ? 1 : null;
        const result = await api.post<{ events: Array<{ id: string }> }>("/api/events", {
          bandId,
          ...payload,
          recurrenceEveryDays,
          recurrenceCount: recurrenceEveryDays ? Math.min(104, Math.max(2, Number(count) || 2)) : null,
          isPublic: kind === "gig" && isPublic,
        });
        toast.success(result.events.length > 1 ? t("{0} Termine angelegt.", { 0: result.events.length }) : t("Termin angelegt – die Band wird benachrichtigt."));
        if (result.events[0]) onCreated?.(result.events[0].id);
      }
      await revalidate("/api/calendar/overview", "/api/events", "/api/setlists");
      onClose();
    } catch (error) {
      toast.error(errorMessage(error));
    } finally {
      setSaving(false);
    }
  };

  return (
    <form className="space-y-4" onSubmit={(evt) => { evt.preventDefault(); void submit(); }}>
      <Segmented
        className="w-full"
        value={kind}
        onChange={(value) => {
          if (!title.trim() || title === defaultTitle(kind)) setTitle(defaultTitle(value));
          setKind(value);
        }}
        items={(Object.keys(EVENT_KIND_LABEL) as EventKind[]).map((value) => ({ value, label: EVENT_KIND_LABEL[value] }))}
      />
      <Field label={t("Titel")}>
        {(id) => <Input id={id} autoFocus value={title} onChange={(evt) => setTitle(evt.target.value)} placeholder={kind === "gig" ? t("z. B. Clubshow im Molotow") : t("Titel")} required />}
      </Field>
      <div className="grid grid-cols-[1.4fr_1fr_1fr] gap-2">
        <Field label={t("Datum")}>{(id) => <Input id={id} type="date" value={date} onChange={(evt) => setDate(evt.target.value)} required />}</Field>
        <Field label={t("Von")}>{(id) => <Input id={id} type="time" value={start} onChange={(evt) => setStart(evt.target.value)} required />}</Field>
        <Field label={t("Bis")}>{(id) => <Input id={id} type="time" value={end} onChange={(evt) => setEnd(evt.target.value)} />}</Field>
      </div>
      <Field label={t("Ort")} optional>
        {(id) => (
          <div className="relative">
            <MapPin className="pointer-events-none absolute left-3 top-1/2 size-4 -translate-y-1/2 text-subtle" />
            <Input
              id={id}
              value={venue}
              onChange={(evt) => {
                setVenue(evt.target.value);
                setVenueQuery(evt.target.value);
                setVenueContactId(null);
                if (evt.target.value.trim().length < 4) setSuggestions([]);
              }}
              placeholder={t("Proberaum, Club oder Adresse")}
              className="pl-9"
              autoComplete="off"
            />
            {suggestions.length > 0 || venueContacts.length > 0 ? (
              <ul className="absolute inset-x-0 top-full z-10 mt-1 overflow-hidden rounded-xl border border-border bg-surface p-1 shadow-float">
                {venueContacts.map((contact) => (
                  <li key={contact.id}>
                    <button
                      type="button"
                      className="flex w-full items-center gap-2 truncate rounded-lg px-2.5 py-2 text-left text-sm hover:bg-surface-2"
                      onClick={() => {
                        setVenue([contact.name, contactAddress(contact)].filter(Boolean).join(", "));
                        setVenueContactId(contact.id);
                        setSuggestions([]);
                        setVenueQuery("");
                      }}
                    >
                      <BookUser className="size-3.5 shrink-0 text-accent-text" /><span className="truncate">{contact.name}{contact.city ? <span className="text-muted"> · {contact.city}</span> : null}</span>
                    </button>
                  </li>
                ))}
                {suggestions.map((suggestion) => (
                  <li key={suggestion}>
                    <button
                      type="button"
                      className="w-full truncate rounded-lg px-2.5 py-2 text-left text-sm hover:bg-surface-2"
                      onClick={() => {
                        setVenue(suggestion);
                        setSuggestions([]);
                        setVenueQuery("");
                      }}
                    >
                      {suggestion}
                    </button>
                  </li>
                ))}
              </ul>
            ) : null}
          </div>
        )}
      </Field>
      <div className="grid gap-3 sm:grid-cols-2">
        <Field label={t("Status")}>
          {(id) => (
            <Select id={id} value={status} onChange={(evt) => setStatus(evt.target.value as EventStatus)}>
              {(Object.keys(EVENT_STATUS_LABEL) as EventStatus[]).map((value) => <option key={value} value={value}>{EVENT_STATUS_LABEL[value]}</option>)}
            </Select>
          )}
        </Field>
        <Field label={t("Setlist")} optional>
          {(id) => (
            <Select id={id} value={setlistId} onChange={(evt) => setSetlistId(evt.target.value)}>
              <option value="">{t("Keine")}</option>
              {(setlists.data?.setlists ?? []).map((setlist) => <option key={setlist.id} value={setlist.id}>{setlist.name}</option>)}
            </Select>
          )}
        </Field>
      </div>
      {!event ? (
        <div className="grid grid-cols-[1fr_auto] items-end gap-2">
          <Field label={t("Wiederholen")}>
            {(id) => (
              <Select id={id} value={recurrence} onChange={(evt) => setRecurrence(evt.target.value as Recurrence)}>
                <option value="none">{t("Einmalig")}</option>
                <option value="weekly">{t("Jede Woche")}</option>
                <option value="biweekly">{t("Alle 2 Wochen")}</option>
                <option value="daily">{t("Täglich")}</option>
              </Select>
            )}
          </Field>
          {recurrence !== "none" ? (
            <Field label={t("Anzahl")}>{(id) => <Input id={id} type="number" min={2} max={104} value={count} onChange={(evt) => setCount(evt.target.value)} className="w-24" />}</Field>
          ) : null}
        </div>
      ) : event.recurrenceGroupId ? (
        <label className="flex items-center gap-2.5 rounded-xl bg-surface-2 px-3 py-2.5 text-sm">
          <input type="checkbox" checked={applyToSeries} onChange={(evt) => setApplyToSeries(evt.target.checked)} className="size-4 accent-[var(--accent)]" />
          {t("Titel, Ort, Typ und Notizen für die ganze Serie übernehmen")}
        </label>
      ) : null}
      {!event && kind === "gig" && can("public.manage") ? (
        <Switch
          checked={isPublic}
          onChange={setIsPublic}
          label={t("Auf der öffentlichen Bandseite zeigen")}
          description={t("Erscheint in der Konzertliste und im öffentlichen Kalender-Abo.")}
        />
      ) : null}
      <Field label={t("Notizen")} optional>
        {(id) => <Textarea id={id} rows={3} value={notes} onChange={(evt) => setNotes(evt.target.value)} placeholder={t("Soundcheck 18:00, Backline vorhanden, Gage …")} />}
      </Field>
      <div className="flex flex-col-reverse gap-2 pt-2 sm:flex-row sm:justify-end">
        <Button onClick={onClose}>{t("Abbrechen")}</Button>
        <Button type="submit" variant="primary" loading={saving} disabled={!title.trim()}>{event ? t("Speichern") : t("Termin anlegen")}</Button>
      </div>
    </form>
  );
}

export function EventDialog({ open, onClose, event, draft, onCreated }: { open: boolean; onClose: () => void; event: BandEvent | null; draft: EventDraft | null; onCreated?: (eventId: string) => void }) {
  return (
    <Dialog open={open} onClose={onClose} title={event ? t("Termin bearbeiten") : t("Neuer Termin")}>
      {open ? <EventForm key={event?.id ?? JSON.stringify(draft)} event={event} draft={draft} onClose={onClose} onCreated={onCreated} /> : null}
    </Dialog>
  );
}
