import { NextRequest, NextResponse } from "next/server";
import { prisma } from "@/lib/prisma";
import { requireAuthUser } from "@/lib/auth";
import { errorResponse, HttpError } from "@/lib/http";
import { requireInstanceAdmin } from "@/lib/legal";
import { isMailConfigured, sendMail } from "@/lib/mailer";
import { consumeRateLimit } from "@/lib/rate-limit";
import { collectServerStatus } from "@/lib/server-status";

export const runtime = "nodejs";

export async function GET(request: NextRequest) {
  try {
    const session = await requireAuthUser(request);
    await requireInstanceAdmin(session.userId);
    return NextResponse.json(await collectServerStatus());
  } catch (error) {
    return errorResponse(error);
  }
}

/** Sends a test mail to the administrator's own address and reports the SMTP error, if any. */
export async function POST(request: NextRequest) {
  try {
    const session = await requireAuthUser(request);
    await requireInstanceAdmin(session.userId);
    if (!isMailConfigured()) throw new HttpError("SMTP ist nicht konfiguriert.", 409);
    await consumeRateLimit(`test-mail:${session.userId}`, 10, 60 * 60 * 1000);
    const user = await prisma.appUser.findUniqueOrThrow({ where: { id: session.userId }, select: { email: true } });
    const result = await sendMail({ to: user.email, subject: "Bandival Testmail", text: "Der Mailversand funktioniert." });
    if (!result.sent) throw new HttpError(result.reason ?? "SMTP-Versand fehlgeschlagen.", 502);
    return NextResponse.json({ ok: true, to: user.email });
  } catch (error) {
    return errorResponse(error, "Testmail konnte nicht verschickt werden.");
  }
}
