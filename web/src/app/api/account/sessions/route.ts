import { NextRequest, NextResponse } from "next/server";
import { z } from "zod";
import { prisma } from "@/lib/prisma";
import { currentSessionId, requireAuthUser } from "@/lib/auth";
import { errorResponse, HttpError } from "@/lib/http";

/** Signed-in devices of the account. */
export async function GET(request: NextRequest) {
  try {
    const { userId } = await requireAuthUser(request);
    const [current, sessions] = await Promise.all([
      currentSessionId(request),
      prisma.authSession.findMany({
        where: { userId, revokedAt: null, expiresAt: { gt: new Date() } },
        orderBy: { lastActivityAt: "desc" },
        take: 100,
        select: { id: true, userAgent: true, ipAddress: true, lastActivityAt: true, createdAt: true },
      }),
    ]);
    return NextResponse.json({ sessions: sessions.map((entry) => ({ ...entry, current: entry.id === current })) });
  } catch (error) {
    return errorResponse(error);
  }
}

const schema = z.union([z.object({ sessionId: z.string().uuid() }), z.object({ others: z.literal(true) })]);

/** Signs out one device or all others. */
export async function DELETE(request: NextRequest) {
  try {
    const { userId } = await requireAuthUser(request);
    const payload = schema.parse(await request.json());
    const current = await currentSessionId(request);
    if ("sessionId" in payload && payload.sessionId === current) throw new HttpError("Dieses Gerät meldest du über „Abmelden“ ab.", 400);
    const result = await prisma.authSession.updateMany({
      where: { userId, revokedAt: null, ...("sessionId" in payload ? { id: payload.sessionId } : { id: { not: current ?? undefined } }) },
      data: { revokedAt: new Date() },
    });
    return NextResponse.json({ ok: true, revoked: result.count });
  } catch (error) {
    return errorResponse(error, "Abmelden fehlgeschlagen.");
  }
}
