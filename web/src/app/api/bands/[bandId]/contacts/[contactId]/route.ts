import { NextRequest, NextResponse } from "next/server";
import { prisma } from "@/lib/prisma";
import { requireAuthUser, requireBandAction } from "@/lib/auth";
import { parseUuid } from "@/lib/api";
import { assertContactsInBand, contactSchema } from "@/lib/contacts";
import { errorResponse } from "@/lib/http";

type Context = { params: Promise<{ bandId: string; contactId: string }> };

async function authorize(request: NextRequest, context: Context) {
  const session = await requireAuthUser(request);
  const params = await context.params;
  const bandId = parseUuid(params.bandId, "Band-ID");
  const contactId = parseUuid(params.contactId, "Kontakt-ID");
  await requireBandAction(session.userId, bandId, "events.manage");
  await assertContactsInBand(bandId, [contactId]);
  return contactId;
}

export async function PATCH(request: NextRequest, context: Context) {
  try {
    const id = await authorize(request, context);
    const contact = await prisma.bandContact.update({ where: { id }, data: contactSchema.partial().parse(await request.json()) });
    return NextResponse.json({ contact });
  } catch (error) {
    return errorResponse(error, "Kontakt konnte nicht gespeichert werden.");
  }
}

export async function DELETE(request: NextRequest, context: Context) {
  try {
    await prisma.bandContact.delete({ where: { id: await authorize(request, context) } });
    return NextResponse.json({ ok: true });
  } catch (error) {
    return errorResponse(error, "Kontakt konnte nicht gelöscht werden.");
  }
}
