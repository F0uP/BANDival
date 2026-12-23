import { prisma } from "@/lib/prisma";
import { AuthError, writeAuditLog } from "@/lib/auth";
import { deliver } from "@/lib/notifications";
import { intlLocaleOf } from "@/lib/i18n/core";
import { HttpError } from "@/lib/http";
import { verifyRsvpToken, type RsvpStatus } from "@/lib/rsvp-token";

const HOUR = 3_600_000;

/**
 * Stores an explicit answer to an event (`null` removes it, the calendar/day availability applies again).
 * Owners and admins are alerted when somebody drops out of a gig, or of any other event within 48 hours.
 */
export async function setRsvp(args: { eventId: string; userId: string; status: RsvpStatus | null; note?: string | null }) {
  const event = await prisma.event.findUnique({
    where: { id: args.eventId },
    select: { bandId: true, title: true, kind: true, status: true, startsAt: true, band: { select: { timezone: true } } },
  });
  if (!event || event.status === "availability_template") throw new AuthError("Termin nicht gefunden.", 404);

  const key = { eventId_userId: { eventId: args.eventId, userId: args.userId } };
  const before = await prisma.eventAvailability.findUnique({ where: key, select: { status: true } });
  if (args.status === null) {
    await prisma.eventAvailability.deleteMany({ where: { eventId: args.eventId, userId: args.userId } });
    return null;
  }
  const availability = await prisma.eventAvailability.upsert({
    where: key,
    create: { eventId: args.eventId, userId: args.userId, status: args.status, note: args.note || null },
    update: { status: args.status, note: args.note === undefined ? undefined : args.note || null },
  });
  if (before?.status === args.status) return availability; // only the note changed

  await writeAuditLog({
    bandId: event.bandId,
    actorUserId: args.userId,
    action: "availability_updated",
    entityType: "event",
    entityId: args.eventId,
    payload: { status: args.status, title: event.title },
  });

  const until = event.startsAt.getTime() - Date.now();
  if (args.status === "unavailable" && event.status !== "cancelled" && until > 0 && (event.kind === "gig" || until < 48 * HOUR)) {
    await alertOrganizers({ ...event, eventId: args.eventId, userId: args.userId, note: availability.note }).catch((error) => console.error("[rsvp]", error));
  }
  return availability;
}

async function alertOrganizers(event: { eventId: string; bandId: string; title: string; startsAt: Date; userId: string; note: string | null; band: { timezone: string } }) {
  const [person, organizers] = await Promise.all([
    prisma.appUser.findUnique({ where: { id: event.userId }, select: { displayName: true } }),
    prisma.bandMember.findMany({ where: { bandId: event.bandId, role: { in: ["owner", "admin"] }, userId: { not: event.userId } }, select: { userId: true } }),
  ]);
  const name = person?.displayName ?? "?";
  const when = (locale: "de" | "en") => event.startsAt.toLocaleString(intlLocaleOf(locale), {
    timeZone: event.band.timezone, weekday: "short", day: "numeric", month: "short", hour: "2-digit", minute: "2-digit",
  });
  const note = event.note ? ` – „${event.note}“` : "";
  await deliver(organizers.map((member) => member.userId), {
    bandId: event.bandId,
    kind: "event",
    type: "event_dropout",
    title: `Absage: ${name} kann nicht bei ${event.title}`,
    body: `${when("de")}${note}`,
    render: (t, locale) => ({ title: t("Absage: {0} kann nicht bei {1}", { 0: name, 1: event.title }), body: `${when(locale)}${note}` }),
    payload: { eventId: event.eventId },
  });
}

/* ---------------- Signed one-tap links ---------------- */

/** Event and current answer behind a link – null if invalid, expired, cancelled or the person left the band. */
export async function loadRsvpLink(token: string) {
  const parsed = verifyRsvpToken(token);
  if (!parsed) return null;
  const event = await prisma.event.findFirst({
    where: {
      id: parsed.eventId,
      status: { notIn: ["cancelled", "availability_template"] },
      startsAt: { gt: new Date() },
      band: { members: { some: { userId: parsed.userId, role: { not: "guest" } } } },
    },
    select: {
      id: true, title: true, kind: true, startsAt: true, endsAt: true, venueLabel: true,
      band: { select: { name: true, timezone: true } },
      availabilities: { where: { userId: parsed.userId }, select: { status: true, note: true } },
    },
  });
  if (!event) return null;
  const { availabilities: [answer], ...rest } = event;
  return { userId: parsed.userId, event: rest, status: (answer?.status ?? null) as RsvpStatus | null, note: answer?.note ?? null };
}

export async function answerByToken(token: string, status: RsvpStatus, note?: string | null) {
  const link = await loadRsvpLink(token);
  if (!link) throw new HttpError("Der Link ist ungültig oder abgelaufen.", 404);
  await setRsvp({ eventId: link.event.id, userId: link.userId, status, note });
  return { id: link.event.id, title: link.event.title };
}
