import { NextRequest, NextResponse } from "next/server";
import { z } from "zod";
import { errorResponse, HttpError } from "@/lib/http";
import { answerByToken, loadRsvpLink } from "@/lib/rsvp";

type Context = { params: Promise<{ token: string }> };

const bodySchema = z.object({
  status: z.enum(["available", "maybe", "unavailable"]).optional(),
  note: z.string().trim().max(1500).nullable().optional(),
});

/** What the link is about and the current answer (never changes anything – mail scanners open links). */
export async function GET(_request: NextRequest, context: Context) {
  try {
    const link = await loadRsvpLink((await context.params).token);
    if (!link) throw new HttpError("Der Link ist ungültig oder abgelaufen.", 404);
    return NextResponse.json({ event: link.event, status: link.status, note: link.note });
  } catch (error) {
    return errorResponse(error);
  }
}

/** Stores the answer. Called by the confirmation page, push notification buttons and ntfy actions. */
export async function POST(request: NextRequest, context: Context) {
  try {
    const body = bodySchema.parse(await request.json().catch(() => ({})));
    const status = body.status ?? bodySchema.shape.status.parse(request.nextUrl.searchParams.get("s") ?? undefined);
    if (!status) throw new HttpError("Bitte eine Antwort auswählen.", 400);
    const event = await answerByToken((await context.params).token, status, body.note);
    return NextResponse.json({ ok: true, status, event });
  } catch (error) {
    return errorResponse(error, "Antwort konnte nicht gespeichert werden.");
  }
}
