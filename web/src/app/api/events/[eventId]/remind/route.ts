import { NextRequest, NextResponse } from "next/server";
import { prisma } from "@/lib/prisma";
import { assertEventAccess, requireAuthUser, requireBandAction, writeAuditLog } from "@/lib/auth";
import { parseUuid } from "@/lib/api";
import { errorResponse, HttpError } from "@/lib/http";
import { loadEnrichedEvents } from "@/lib/events";
import { intlLocaleOf } from "@/lib/i18n/core";
import { claimJob } from "@/lib/jobs";
import { deliver } from "@/lib/notifications";
import { dateKeyInZone } from "@/lib/dates";

/** "Fehlende erinnern": asks everybody without an answer (at most once per event and day). */
export async function POST(request: NextRequest, context: { params: Promise<{ eventId: string }> }) {
  try {
    const session = await requireAuthUser(request);
    const eventId = parseUuid((await context.params).eventId, "Termin-ID");
    const { bandId } = await assertEventAccess(session.userId, eventId);
    await requireBandAction(session.userId, bandId, "events.manage");
    const event = await prisma.event.findUniqueOrThrow({ where: { id: eventId }, select: { title: true, startsAt: true, venueLabel: true, status: true, band: { select: { timezone: true } } } });
    if (event.startsAt <= new Date() || event.status === "cancelled") throw new HttpError("Der Termin ist vorbei oder abgesagt.", 409);

    const timeZone = event.band.timezone;
    const enriched = (await loadEnrichedEvents({ bandId, timeZone, userId: session.userId, from: event.startsAt, to: new Date(event.startsAt.getTime() + 1) })).find((entry) => entry.id === eventId);
    const missing = (enriched?.availability.members ?? []).filter((member) => member.status === null && member.userId !== session.userId).map((member) => member.userId);
    if (missing.length === 0) throw new HttpError("Alle haben schon geantwortet.", 409);
    if (!(await claimJob(`manual-nudge:${eventId}:${dateKeyInZone(new Date(), timeZone)}`))) {
      throw new HttpError("Für diesen Termin wurde heute schon erinnert.", 429);
    }

    const when = (locale: "de" | "en") => event.startsAt.toLocaleString(intlLocaleOf(locale), { timeZone, weekday: "short", day: "numeric", month: "short", hour: "2-digit", minute: "2-digit" });
    const place = event.venueLabel ? ` · ${event.venueLabel}` : "";
    await deliver(missing, {
      bandId,
      // Sent on purpose by the organizer – not one of the automatic reminders that can be switched off.
      kind: "event",
      type: "event_rsvp_nudge",
      title: `Kannst du? ${event.title}`,
      body: `${when("de")}${place} – bitte sag kurz zu oder ab.`,
      render: (t, locale) => ({ title: t("Kannst du? {0}", { 0: event.title }), body: t("{0} – bitte sag kurz zu oder ab.", { 0: `${when(locale)}${place}` }) }),
      payload: { eventId },
      rsvp: { eventId, startsAt: event.startsAt },
    });
    await writeAuditLog({ bandId, actorUserId: session.userId, action: "event_reminded", entityType: "event", entityId: eventId, payload: { title: event.title, count: missing.length } });
    return NextResponse.json({ ok: true, reminded: missing.length });
  } catch (error) {
    return errorResponse(error, "Erinnerung konnte nicht verschickt werden.");
  }
}
