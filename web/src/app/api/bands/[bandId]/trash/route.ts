import { NextRequest, NextResponse } from "next/server";
import { prisma } from "@/lib/prisma";
import { requireAuthUser, requireBandMembership } from "@/lib/auth";
import { parseUuid } from "@/lib/api";
import { errorResponse } from "@/lib/http";
import { roleCan } from "@/lib/permissions";
import { TRASH_DAYS } from "@/lib/trash";

/** Trash of the band. Members see (and restore) what they deleted themselves, owners and admins everything. */
export async function GET(request: NextRequest, context: { params: Promise<{ bandId: string }> }) {
  try {
    const session = await requireAuthUser(request);
    const bandId = parseUuid((await context.params).bandId, "Band-ID");
    const role = await requireBandMembership(session.userId, bandId);
    const items = await prisma.trashItem.findMany({
      where: { bandId, ...(roleCan(role, "band.manage") ? {} : { deletedByUserId: session.userId }) },
      orderBy: { deletedAt: "desc" },
      take: 200,
      select: { id: true, kind: true, title: true, deletedAt: true, deletedByUserId: true },
    });
    const people = await prisma.appUser.findMany({
      where: { id: { in: items.map((item) => item.deletedByUserId).filter((id): id is string => Boolean(id)) } },
      select: { id: true, displayName: true },
    });
    const names = new Map(people.map((person) => [person.id, person.displayName]));
    return NextResponse.json({
      items: items.map(({ deletedByUserId, ...item }) => ({
        ...item,
        deletedBy: deletedByUserId ? names.get(deletedByUserId) ?? null : null,
        expiresAt: new Date(item.deletedAt.getTime() + TRASH_DAYS * 86_400_000),
      })),
    });
  } catch (error) {
    return errorResponse(error);
  }
}
