import { NextRequest, NextResponse } from "next/server";
import { prisma } from "@/lib/prisma";
import { AuthError, requireAuthUser, requireBandAction, requireBandMembership, writeAuditLog } from "@/lib/auth";
import { parseUuid } from "@/lib/api";
import { errorResponse } from "@/lib/http";
import { roleCan } from "@/lib/permissions";
import { purgeTrashItem, restoreFromTrash } from "@/lib/trash";

type Context = { params: Promise<{ bandId: string; trashId: string }> };

async function ids(context: Context) {
  const params = await context.params;
  return { bandId: parseUuid(params.bandId, "Band-ID"), trashId: parseUuid(params.trashId, "Papierkorb-ID") };
}

/** Restore. */
export async function POST(request: NextRequest, context: Context) {
  try {
    const session = await requireAuthUser(request);
    const { bandId, trashId } = await ids(context);
    const role = await requireBandMembership(session.userId, bandId);
    const item = await prisma.trashItem.findFirst({ where: { id: trashId, bandId }, select: { deletedByUserId: true } });
    if (!item) throw new AuthError("Der Eintrag ist nicht mehr im Papierkorb.", 404);
    if (item.deletedByUserId !== session.userId && !roleCan(role, "band.manage")) throw new AuthError("Dafür fehlen dir die Berechtigungen.", 403);
    const restored = await restoreFromTrash(trashId, bandId);
    await writeAuditLog({ bandId, actorUserId: session.userId, action: `${restored.kind}_restored`, entityType: restored.kind, entityId: restored.entityId, payload: { title: restored.title, name: restored.title } });
    return NextResponse.json({ ok: true, ...restored });
  } catch (error) {
    return errorResponse(error, "Wiederherstellen fehlgeschlagen.");
  }
}

/** Delete for good, including the files. */
export async function DELETE(request: NextRequest, context: Context) {
  try {
    const session = await requireAuthUser(request);
    const { bandId, trashId } = await ids(context);
    await requireBandAction(session.userId, bandId, "band.manage");
    const item = await prisma.trashItem.findFirst({ where: { id: trashId, bandId } });
    if (!item) throw new AuthError("Der Eintrag ist nicht mehr im Papierkorb.", 404);
    await purgeTrashItem(item);
    return NextResponse.json({ ok: true });
  } catch (error) {
    return errorResponse(error, "Löschen fehlgeschlagen.");
  }
}
