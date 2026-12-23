import { NextRequest, NextResponse } from "next/server";
import { prisma } from "@/lib/prisma";
import { requireAuthUser, requireBandAction, requireBandMembership } from "@/lib/auth";
import { parseUuid } from "@/lib/api";
import { contactSchema } from "@/lib/contacts";
import { errorResponse } from "@/lib/http";

type Context = { params: Promise<{ bandId: string }> };

export async function GET(request: NextRequest, context: Context) {
  try {
    const session = await requireAuthUser(request);
    const bandId = parseUuid((await context.params).bandId, "Band-ID");
    await requireBandMembership(session.userId, bandId);
    const contacts = await prisma.bandContact.findMany({
      where: { bandId },
      orderBy: { name: "asc" },
      take: 1000,
      include: { _count: { select: { venueEvents: true, promoterEvents: true } } },
    });
    return NextResponse.json({ contacts: contacts.map(({ _count, ...contact }) => ({ ...contact, events: _count.venueEvents + _count.promoterEvents })) });
  } catch (error) {
    return errorResponse(error);
  }
}

export async function POST(request: NextRequest, context: Context) {
  try {
    const session = await requireAuthUser(request);
    const bandId = parseUuid((await context.params).bandId, "Band-ID");
    await requireBandAction(session.userId, bandId, "events.manage");
    const contact = await prisma.bandContact.create({ data: { bandId, ...contactSchema.parse(await request.json()) } });
    return NextResponse.json({ contact }, { status: 201 });
  } catch (error) {
    return errorResponse(error, "Kontakt konnte nicht gespeichert werden.");
  }
}
