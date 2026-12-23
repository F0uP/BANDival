import { NextRequest, NextResponse } from "next/server";
import { z } from "zod";
import { AuthError, requireAuthUser, requireBandAction, writeAuditLog } from "@/lib/auth";
import { parseUuid } from "@/lib/api";
import { errorResponse } from "@/lib/http";
import { buildBandSnapshot, restoreBandSnapshot } from "@/lib/backup";

type Context = { params: Promise<{ bandId: string }> };

const rows = z.array(z.record(z.string(), z.unknown()));

/** Accepts backups of every version (v2 download, v3 nightly, v4) – tables missing in old files are optional. */
const backupSchema = z.object({
  version: z.number().optional(),
  data: z.object({
    band: z.object({ id: z.string(), name: z.string() }).passthrough(),
    songs: rows,
  }).catchall(z.unknown()),
});

export async function GET(request: NextRequest, context: Context) {
  try {
    const session = await requireAuthUser(request);
    const bandId = parseUuid((await context.params).bandId, "Band-ID");
    await requireBandAction(session.userId, bandId, "backup.export");

    const snapshot = await buildBandSnapshot(bandId);
    if (!snapshot) {
      throw new AuthError("Band nicht gefunden.", 404);
    }
    return NextResponse.json(snapshot, {
      headers: {
        "Content-Disposition": `attachment; filename="bandival-backup-${new Date().toISOString().slice(0, 10)}.json"`,
      },
    });
  } catch (error) {
    return errorResponse(error, "Backup konnte nicht exportiert werden.");
  }
}

export async function POST(request: NextRequest, context: Context) {
  try {
    const session = await requireAuthUser(request);
    const bandId = parseUuid((await context.params).bandId, "Band-ID");
    await requireBandAction(session.userId, bandId, "backup.restore");

    const raw = (await request.json()) as Record<string, unknown>;
    // Accept both the raw snapshot and the legacy `{ payload: snapshot }` wrapper.
    const candidate = raw && typeof raw === "object" && "payload" in raw ? raw.payload : raw;
    const parsed = backupSchema.safeParse(candidate);
    if (!parsed.success) {
      throw new AuthError("Die Datei ist kein gültiges Bandival-Backup.", 400);
    }
    const snapshot = parsed.data.data;
    if (snapshot.band.id !== bandId) {
      throw new AuthError("Dieses Backup gehört zu einer anderen Band.", 400);
    }

    const summary = await restoreBandSnapshot(bandId, snapshot, session.userId);

    await writeAuditLog({
      bandId,
      actorUserId: session.userId,
      action: "backup_restored",
      entityType: "band",
      entityId: bandId,
      payload: { restoredAt: new Date().toISOString(), version: parsed.data.version ?? null, skipped: summary.skipped },
    });

    return NextResponse.json({ ok: true, ...summary });
  } catch (error) {
    return errorResponse(error, "Backup konnte nicht wiederhergestellt werden.");
  }
}
