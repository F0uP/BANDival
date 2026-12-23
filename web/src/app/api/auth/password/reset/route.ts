import bcrypt from "bcryptjs";
import { assertAcceptablePassword } from "@/lib/password-breach";
import { PASSWORD_MAX_LENGTH } from "@/lib/password-policy";
import { NextRequest, NextResponse } from "next/server";
import { z } from "zod";
import { prisma } from "@/lib/prisma";
import { errorResponse } from "@/lib/http";
import { AuthError } from "@/lib/auth";
import { findValidUserToken } from "@/lib/tokens";

const schema = z.object({
  token: z.string().min(10).max(200),
  password: z.string().min(1).max(PASSWORD_MAX_LENGTH),
});

/** Context for the password checklist (name/e-mail must not be part of the password). Only for valid links. */
export async function GET(request: NextRequest) {
  try {
    const token = request.nextUrl.searchParams.get("token") ?? "";
    if (token.length < 10 || token.length > 200) throw new AuthError("Der Link ist ungültig oder abgelaufen.", 400);
    const { userId } = await findValidUserToken(token, "password_reset");
    const account = await prisma.appUser.findUnique({ where: { id: userId }, select: { email: true, displayName: true } });
    return NextResponse.json({ email: account?.email ?? null, name: account?.displayName ?? null });
  } catch (error) {
    return errorResponse(error, "Der Link ist ungültig oder abgelaufen.");
  }
}

export async function POST(request: NextRequest) {
  try {
    const payload = schema.parse(await request.json());
    // Validate first, use the link up only together with the password change: a rejected password
    // (policy, data breach) must not burn the link.
    const token = await findValidUserToken(payload.token, "password_reset");
    const userId = token.userId;
    const account = await prisma.appUser.findUnique({ where: { id: userId }, select: { email: true, displayName: true } });
    await assertAcceptablePassword(payload.password, { email: account?.email, name: account?.displayName });
    const passwordHash = await bcrypt.hash(payload.password, 12);

    await prisma.$transaction(async (tx) => {
      const used = await tx.userToken.updateMany({ where: { id: token.id, usedAt: null }, data: { usedAt: new Date() } });
      if (used.count !== 1) throw new AuthError("Der Link wurde bereits verwendet.", 400);
      await tx.appUser.update({
        where: { id: userId },
        // The link reached the mailbox, so the address is verified as well.
        data: { passwordHash, emailVerifiedAt: new Date() },
      });
      await tx.authSession.updateMany({ where: { userId, revokedAt: null }, data: { revokedAt: new Date() } });
    });

    return NextResponse.json({ ok: true });
  } catch (error) {
    return errorResponse(error, "Passwort konnte nicht zurückgesetzt werden.");
  }
}
