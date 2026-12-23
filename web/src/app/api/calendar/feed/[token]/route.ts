import { NextRequest, NextResponse } from "next/server";
import { prisma } from "@/lib/prisma";
import { timeInZone } from "@/lib/dates";
import { translatorFor, userLocale } from "@/lib/notifications";
import { safeEqual, signCalendarFeed } from "@/lib/auth";
import { buildIcsCalendar } from "@/lib/ics";
import { getAppBaseUrl } from "@/lib/mailer";

export const dynamic = "force-dynamic";

/** Public, token-protected iCalendar feed of a band's events (for calendar app subscriptions). */
export async function GET(request: NextRequest, context: { params: Promise<{ token: string }> }) {
  const raw = (await context.params).token.replace(/\.ics$/i, "");
  const [memberId, signature] = raw.split(".");

  if (!memberId || !signature || !/^[0-9a-f-]{36}$/i.test(memberId)) {
    return new NextResponse("Not found", { status: 404 });
  }

  const member = await prisma.bandMember.findUnique({
    where: { id: memberId },
    select: { id: true, calendarFeedVersion: true, bandId: true, role: true, band: { select: { name: true, timezone: true } }, user: { select: { locale: true } } },
  });
  if (!member || member.role === "guest" || !safeEqual(signCalendarFeed(member.id, member.calendarFeedVersion), signature)) {
    return new NextResponse("Not found", { status: 404 });
  }

  const since = new Date(Date.now() - 90 * 24 * 60 * 60 * 1000);
  const events = await prisma.event.findMany({
    where: { bandId: member.bandId, status: { not: "availability_template" }, startsAt: { gte: since } },
    orderBy: { startsAt: "asc" },
    take: 1000,
    select: { id: true, title: true, kind: true, startsAt: true, endsAt: true, venueLabel: true, notes: true, status: true, updatedAt: true, loadInAt: true, soundcheckAt: true, doorsAt: true, contactName: true, contactPhone: true, setlist: { select: { name: true } } },
  });

  // Running order and contact right in the phone's calendar – readable offline on the way to the gig.
  const locale = userLocale(member.user.locale);
  const t = translatorFor(locale);
  const describe = (event: (typeof events)[number]) => {
    const time = (value: Date | null, label: string) => (value ? `${label} ${timeInZone(value, member.band.timezone)}` : null);
    const schedule = [time(event.loadInAt, t("Load-in")), time(event.soundcheckAt, t("Soundcheck")), time(event.doorsAt, t("Einlass"))].filter(Boolean).join(" · ");
    const contact = [event.contactName, event.contactPhone].filter(Boolean).join(", ");
    return [
      schedule,
      contact ? `${t("Kontakt")}: ${contact}` : null,
      event.setlist ? `${t("Setlist")}: ${event.setlist.name}` : null,
      event.notes,
    ].filter(Boolean).join("\n") || null;
  };

  const baseUrl = process.env.APP_BASE_URL ? getAppBaseUrl() : request.nextUrl.origin;
  const host = new URL(baseUrl).hostname || "bandival";
  const body = buildIcsCalendar({
    name: `${member.band.name} (Bandival)`,
    host,
    events: events.map((event) => ({ ...event, notes: describe(event), url: `${baseUrl}/app/events/${event.id}` })),
  });

  return new NextResponse(body, {
    headers: {
      "Content-Type": "text/calendar; charset=utf-8",
      "Content-Disposition": `inline; filename="bandival.ics"`,
      "Cache-Control": "private, max-age=300",
    },
  });
}
