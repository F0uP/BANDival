import { NextRequest, NextResponse } from "next/server";
import { z } from "zod";
import { prisma } from "@/lib/prisma";
import { assertEventAccess, requireAuthUser } from "@/lib/auth";
import { parseUuid } from "@/lib/api";
import { errorResponse } from "@/lib/http";
import { setRsvp } from "@/lib/rsvp";

const upsertSchema = z.object({
  /** `null` removes the explicit answer so the calendar/day availability applies again. */
  status: z.enum(["available", "maybe", "unavailable"]).nullable(),
  note: z.string().trim().max(1500).nullable().optional(),
});

type Context = { params: Promise<{ eventId: string }> };

export async function GET(request: NextRequest, context: Context) {
  try {
    const session = await requireAuthUser(request);
    const eventId = parseUuid((await context.params).eventId, "Termin-ID");
    await assertEventAccess(session.userId, eventId);

    const availabilities = await prisma.eventAvailability.findMany({
      where: { eventId },
      include: { user: { select: { id: true, displayName: true, avatarUrl: true } } },
      orderBy: { updatedAt: "desc" },
    });

    return NextResponse.json({ availabilities });
  } catch (error) {
    return errorResponse(error);
  }
}

export async function PUT(request: NextRequest, context: Context) {
  try {
    const session = await requireAuthUser(request);
    const eventId = parseUuid((await context.params).eventId, "Termin-ID");
    await assertEventAccess(session.userId, eventId);
    const payload = upsertSchema.parse(await request.json());
    const availability = await setRsvp({ eventId, userId: session.userId, status: payload.status, note: payload.note });
    return NextResponse.json({ availability });
  } catch (error) {
    return errorResponse(error, "Verfügbarkeit konnte nicht gespeichert werden.");
  }
}
