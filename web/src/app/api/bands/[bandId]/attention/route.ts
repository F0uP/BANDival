import { NextRequest, NextResponse } from "next/server";
import { prisma } from "@/lib/prisma";
import { requireAuthUser, requireBandAction } from "@/lib/auth";
import { parseUuid } from "@/lib/api";
import { errorResponse } from "@/lib/http";
import { loadEnrichedEvents } from "@/lib/events";

const DAY = 86_400_000;

type Item = { id: string; kind: string; priority: number; title: string; at: string | null; count?: number; url: string };

/** "Braucht deine Aufmerksamkeit": open organisational points for owners and admins, derived from existing data. */
export async function GET(request: NextRequest, context: { params: Promise<{ bandId: string }> }) {
  try {
    const session = await requireAuthUser(request);
    const bandId = parseUuid((await context.params).bandId, "Band-ID");
    await requireBandAction(session.userId, bandId, "band.manage");
    const now = new Date();
    const band = await prisma.band.findUniqueOrThrow({ where: { id: bandId }, select: { timezone: true } });

    const [events, gigs, unpaid, overdue, invites, conflicts] = await Promise.all([
      loadEnrichedEvents({ bandId, timeZone: band.timezone, userId: session.userId, from: now, to: new Date(now.getTime() + 14 * DAY) }),
      prisma.event.findMany({
        where: { bandId, kind: "gig", status: { notIn: ["cancelled", "availability_template"] }, startsAt: { gt: now, lt: new Date(now.getTime() + 21 * DAY) } },
        orderBy: { startsAt: "asc" }, take: 20,
        select: { id: true, title: true, startsAt: true, setlistId: true, loadInAt: true, contactName: true, contactPhone: true, promoterContactId: true },
      }),
      prisma.event.findMany({
        where: { bandId, kind: "gig", status: { notIn: ["cancelled", "availability_template"] }, startsAt: { lt: now, gt: new Date(now.getTime() - 365 * DAY) }, feeCents: { gt: 0 }, OR: [{ feeStatus: null }, { feeStatus: "open" }] },
        orderBy: { startsAt: "asc" }, take: 10, select: { id: true, title: true, startsAt: true },
      }),
      prisma.invoice.findMany({ where: { bandId, status: "issued", cancelsNumber: null, dueDate: { lt: now } }, orderBy: { dueDate: "asc" }, take: 10, select: { id: true, number: true, dueDate: true } }),
      prisma.bandInvite.count({ where: { bandId, acceptedAt: null, revokedAt: null, expiresAt: { gt: now, lt: new Date(now.getTime() + 2 * DAY) } } }),
      prisma.mergeConflict.count({ where: { bandId, userId: session.userId, status: "open" } }),
    ]);

    const items: Item[] = [];
    for (const event of events) {
      if (event.status === "cancelled") continue;
      const { unavailable, unknown } = event.availability.summary;
      const days = (new Date(event.startsAt).getTime() - now.getTime()) / DAY;
      const url = `/app/events/${event.id}`;
      const base = { title: event.title, at: new Date(event.startsAt).toISOString(), url };
      if (event.kind === "gig" && unavailable > 0) items.push({ id: `dropout:${event.id}`, kind: "gig_dropout", priority: 0, count: unavailable, ...base });
      if (unknown > 0 && days < 7) items.push({ id: `rsvp:${event.id}`, kind: "rsvp_missing", priority: event.kind === "gig" ? 1 : 3, count: unknown, ...base });
    }
    for (const gig of gigs) {
      const base = { title: gig.title, at: gig.startsAt.toISOString(), url: `/app/events/${gig.id}` };
      if (!gig.setlistId) items.push({ id: `setlist:${gig.id}`, kind: "gig_without_setlist", priority: 2, ...base });
      if (!gig.loadInAt) items.push({ id: `times:${gig.id}`, kind: "gig_without_times", priority: 4, ...base });
      if (!gig.contactName && !gig.contactPhone && !gig.promoterContactId) items.push({ id: `contact:${gig.id}`, kind: "gig_without_contact", priority: 4, ...base });
    }
    for (const invoice of overdue) items.push({ id: `overdue:${invoice.id}`, kind: "invoice_overdue", priority: 1, title: invoice.number ?? "", at: invoice.dueDate?.toISOString() ?? null, url: `/app/finance/invoices/${invoice.id}` });
    for (const gig of unpaid) items.push({ id: `fee:${gig.id}`, kind: "fee_open", priority: 3, title: gig.title, at: gig.startsAt.toISOString(), url: `/app/events/${gig.id}` });
    if (conflicts) items.push({ id: "conflicts", kind: "merge_conflicts", priority: 2, title: "", at: null, count: conflicts, url: "/app/conflicts" });
    if (invites) items.push({ id: "invites", kind: "invites_expiring", priority: 4, title: "", at: null, count: invites, url: "/app/band" });

    items.sort((a, b) => a.priority - b.priority || (a.at ?? "").localeCompare(b.at ?? ""));
    return NextResponse.json({ items: items.slice(0, 20), total: items.length });
  } catch (error) {
    return errorResponse(error);
  }
}
