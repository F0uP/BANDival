import { mkdir, readdir, stat, unlink, writeFile } from "node:fs/promises";
import path from "node:path";
import { prisma } from "@/lib/prisma";
import { toJsonSafe } from "@/lib/http";

/*
 * Band backups (JSON, without uploaded files).
 *
 * Version 4 contains every band table. The same snapshot is used for the download and the nightly backup.
 *
 * Restore replaces repertoire, setlists, events and tasks with the backup state. Everything that hangs off
 * those rows (notation, parts, stems, comments, logs, guest access, rider links …) is restored from the
 * backup – or, for older backups without these tables, kept from the current data instead of being deleted.
 * Treasury, invoices, tours, contacts and ideas are never deleted by a restore (links to restored songs/events are kept).
 *
 * Security: a backup file is untrusted input. Every child row must reference a parent that belongs to this
 * band and was restored, user references must be people known to the band, and file URLs must point into the
 * band's own upload folders – otherwise a crafted file could write into other bands.
 */

export const BACKUP_VERSION = 4;

type Row = Record<string, unknown>;

/** Collects every table of a band (Prisma objects – Dates, BigInts and Decimals as returned by the client). */
async function collectBandData(bandId: string) {
  const songWhere = { song: { bandId } };
  const eventWhere = { event: { bandId, status: { not: "availability_template" as const } } };
  const [
    albums, songs, lyricsRevisions, audioVersions, audioComments, attachments, stems, scores, parts, threads, posts,
    setlists, setlistItems, guestAccess, rehearsalNotes, rehearsalTasks, kanbanTasks,
    events, availabilities, eventLogs, eventLogSongs, attendance, riderShares,
    tours, tourItems, ideas, transactions, recurringTransactions, invoices, contacts,
  ] = await Promise.all([
    prisma.album.findMany({ where: { bandId } }),
    prisma.song.findMany({ where: { bandId } }),
    prisma.songLyricsRevision.findMany({ where: songWhere }),
    prisma.songAudioVersion.findMany({ where: songWhere }),
    prisma.audioComment.findMany({ where: { audioVersion: songWhere } }),
    prisma.songAttachment.findMany({ where: songWhere }),
    prisma.songStem.findMany({ where: songWhere }),
    prisma.songScore.findMany({ where: songWhere }),
    prisma.songPart.findMany({ where: songWhere }),
    prisma.discussionThread.findMany({ where: songWhere }),
    prisma.discussionPost.findMany({ where: { thread: songWhere } }),
    prisma.setlist.findMany({ where: { bandId } }),
    prisma.setlistItem.findMany({ where: { setlist: { bandId } } }),
    prisma.guestSetlistAccess.findMany({ where: { setlist: { bandId } } }),
    prisma.setlistRehearsalNote.findMany({ where: { setlist: { bandId } } }),
    prisma.setlistRehearsalTask.findMany({ where: { setlist: { bandId } } }),
    prisma.kanbanTask.findMany({ where: { bandId } }),
    prisma.event.findMany({ where: { bandId, status: { not: "availability_template" } } }),
    prisma.eventAvailability.findMany({ where: eventWhere }),
    prisma.eventLog.findMany({ where: eventWhere }),
    prisma.eventLogSong.findMany({ where: eventWhere }),
    prisma.eventAttendance.findMany({ where: eventWhere }),
    prisma.riderShare.findMany({ where: { bandId } }),
    prisma.tour.findMany({ where: { bandId } }),
    prisma.tourItem.findMany({ where: { tour: { bandId } } }),
    prisma.idea.findMany({ where: { bandId } }),
    prisma.financeTransaction.findMany({ where: { bandId } }),
    prisma.recurringTransaction.findMany({ where: { bandId } }),
    prisma.invoice.findMany({ where: { bandId } }),
    prisma.bandContact.findMany({ where: { bandId } }),
  ]);
  return {
    albums, songs, lyricsRevisions, audioVersions, audioComments, attachments, stems, scores, parts, threads, posts,
    setlists, setlistItems, guestAccess, rehearsalNotes, rehearsalTasks, kanbanTasks,
    events, availabilities, eventLogs, eventLogSongs, attendance, riderShares,
    tours, tourItems, ideas, transactions, recurringTransactions, invoices, contacts,
  };
}

type BandData = Awaited<ReturnType<typeof collectBandData>>;
export type BackupTable = keyof BandData;

/** Complete JSON snapshot of a band (everything except uploaded files). */
export async function buildBandSnapshot(bandId: string) {
  const band = await prisma.band.findUnique({
    where: { id: bandId },
    select: { id: true, name: true, slug: true, description: true, timezone: true },
  });
  if (!band) return null;
  const data = await collectBandData(bandId);
  return toJsonSafe({ exportedAt: new Date().toISOString(), version: BACKUP_VERSION, data: { band, ...data } });
}

/* -------------------------------------------------------------------------- */
/* Restore                                                                    */
/* -------------------------------------------------------------------------- */

const str = (value: unknown): string | null => (typeof value === "string" && value ? value : null);
const big = (value: unknown): bigint | null => (value === null || value === undefined || value === "" ? null : BigInt(String(value)));

/** Strips relation objects or unknown nested values a hand-edited file might contain. */
function plain(row: Row): Row {
  const out: Row = {};
  for (const [key, value] of Object.entries(row)) {
    if (value !== null && typeof value === "object" && !Array.isArray(value) && !(value instanceof Date) && key !== "data") continue;
    out[key] = value;
  }
  return out;
}

export type RestoreSummary = { restored: Record<string, number>; skipped: Record<string, number>; keptFromCurrent: string[] };

/**
 * Restores a snapshot (`data` part of a backup) into the band. Runs in one transaction.
 * @param snapshot already parsed JSON; `snapshot.band.id` must equal bandId (checked by the caller)
 */
export async function restoreBandSnapshot(bandId: string, snapshot: Record<string, unknown>, actorUserId: string): Promise<RestoreSummary> {
  const table = (key: BackupTable): Row[] | null => {
    const value = snapshot[key];
    return Array.isArray(value) ? (value.filter((row) => row && typeof row === "object") as Row[]).map(plain) : null;
  };
  const current = await collectBandData(bandId);
  const keptFromCurrent: string[] = [];
  /** Tables that older backups do not contain are taken from the current data (instead of being lost). */
  const rowsFor = (key: BackupTable): Row[] => {
    const fromBackup = table(key);
    if (fromBackup) return fromBackup;
    keptFromCurrent.push(key);
    return (current[key] as unknown as Row[]).map((row) => ({ ...row }));
  };
  const restored: Record<string, number> = {};
  const skipped: Record<string, number> = {};
  const count = (key: string, total: number, kept: number) => {
    restored[key] = kept;
    if (total - kept > 0) skipped[key] = total - kept;
  };

  // People the band knows: current members plus everyone already referenced by the band's data.
  const members = await prisma.bandMember.findMany({ where: { bandId }, select: { id: true, userId: true, role: true } });
  const knownUserIds = new Set(members.map((member) => member.userId));
  for (const rows of Object.values(current) as Row[][]) {
    for (const row of rows) {
      for (const key of ["createdBy", "createdByUserId", "updatedByUserId", "assigneeUserId", "userId"]) {
        const value = str(row[key]);
        if (value) knownUserIds.add(value);
      }
    }
  }
  const existingUsers = new Set((await prisma.appUser.findMany({ where: { id: { in: Array.from(knownUserIds) } }, select: { id: true } })).map((user) => user.id));
  const userOrNull = (value: unknown) => {
    const id = str(value);
    return id && existingUsers.has(id) ? id : null;
  };
  const userOrActor = (value: unknown) => userOrNull(value) ?? actorUserId;
  const guestMemberIds = new Set(members.filter((member) => member.role === "guest").map((member) => member.id));

  const albums = rowsFor("albums");
  const songs = rowsFor("songs");
  const setlists = rowsFor("setlists");
  const events = rowsFor("events");
  const existingTourIds = new Set(current.tours.map((tour) => tour.id));
  const contactIds = new Set(current.contacts.map((contact) => contact.id));

  await prisma.$transaction(async (tx) => {
    // 1. Remove the restorable part of the band (cascades remove the dependents – they are restored below).
    await tx.kanbanTask.deleteMany({ where: { bandId } });
    await tx.setlistItem.deleteMany({ where: { setlist: { bandId } } });
    await tx.event.deleteMany({ where: { bandId, status: { not: "availability_template" } } });
    await tx.setlist.deleteMany({ where: { bandId } });
    await tx.song.deleteMany({ where: { bandId } });
    await tx.album.deleteMany({ where: { bandId } });

    // 2. Top-level rows. IDs that still exist afterwards belong to ANOTHER band – such rows are skipped and
    //    nothing may be attached to them. The sets below contain only rows that really belong to this band.
    const ownIds = async (model: "album" | "song" | "setlist" | "event", ids: string[]) => {
      const delegate = tx[model] as unknown as { findMany(args: object): Promise<Array<{ id: string }>> };
      return new Set((await delegate.findMany({ where: { id: { in: ids }, bandId }, select: { id: true } })).map((row) => row.id));
    };
    const idsOf = (rows: Row[]) => rows.map((row) => str(row.id)).filter((id): id is string => Boolean(id));

    await tx.album.createMany({
      data: albums.map((row) => ({
        ...row,
        bandId,
        coverUrl: str(row.coverUrl)?.startsWith(`/uploads/albums/${row.id}/`) ? row.coverUrl : null,
      })) as never[],
      skipDuplicates: true,
    });
    const albumIds = await ownIds("album", idsOf(albums));
    count("albums", albums.length, albumIds.size);

    await tx.song.createMany({
      data: songs.map((row) => ({
        ...row,
        bandId,
        createdBy: userOrNull(row.createdBy),
        albumId: albumIds.has(str(row.albumId) ?? "") ? row.albumId : null,
      })) as never[],
      skipDuplicates: true,
    });
    const songIds = await ownIds("song", idsOf(songs));
    count("songs", songs.length, songIds.size);

    await tx.setlist.createMany({ data: setlists.map((row) => ({ ...row, bandId })) as never[], skipDuplicates: true });
    const setlistIds = await ownIds("setlist", idsOf(setlists));
    count("setlists", setlists.length, setlistIds.size);

    await tx.event.createMany({
      data: events.map((row) => ({
        ...row,
        bandId,
        setlistId: setlistIds.has(str(row.setlistId) ?? "") ? row.setlistId : null,
        tourId: existingTourIds.has(str(row.tourId) ?? "") ? row.tourId : null,
        venueContactId: contactIds.has(str(row.venueContactId) ?? "") ? row.venueContactId : null,
        promoterContactId: contactIds.has(str(row.promoterContactId) ?? "") ? row.promoterContactId : null,
      })) as never[],
      skipDuplicates: true,
    });
    const eventIds = await ownIds("event", idsOf(events));
    count("events", events.length, eventIds.size);

    const inSongs = (row: Row) => songIds.has(str(row.songId) ?? "");
    const inSetlists = (row: Row) => setlistIds.has(str(row.setlistId) ?? "");
    const inEvents = (row: Row) => eventIds.has(str(row.eventId) ?? "");
    const fileIn = (value: unknown, prefix: string) => {
      const url = str(value);
      return Boolean(url && url.startsWith(prefix) && !url.includes(".."));
    };
    const insert = async (key: string, rows: Row[], keep: (row: Row) => boolean, map: (row: Row) => Row, create: (data: Row[]) => Promise<unknown>) => {
      const kept = rows.filter(keep).map(map);
      if (kept.length) await create(kept);
      count(key, rows.length, kept.length);
      return kept;
    };

    // 3. Song dependents
    await insert("lyricsRevisions", rowsFor("lyricsRevisions"), inSongs, (row) => row,
      (data) => tx.songLyricsRevision.createMany({ data: data as never[], skipDuplicates: true }));
    const audio = await insert("audioVersions", rowsFor("audioVersions"),
      (row) => inSongs(row) && fileIn(row.fileUrl, `/uploads/audio/${row.songId}/`),
      (row) => ({
        ...row,
        fileSizeBytes: big(row.fileSizeBytes),
        originalFileUrl: fileIn(row.originalFileUrl, `/uploads/audio/${row.songId}/`) ? row.originalFileUrl : null,
      }),
      (data) => tx.songAudioVersion.createMany({ data: data as never[], skipDuplicates: true }));
    const audioIds = new Set((await tx.songAudioVersion.findMany({
      where: { id: { in: audio.map((row) => String(row.id)) }, songId: { in: Array.from(songIds) } },
      select: { id: true },
    })).map((row) => row.id));
    await insert("audioComments", rowsFor("audioComments"), (row) => audioIds.has(str(row.audioVersionId) ?? ""),
      (row) => ({ ...row, userId: userOrNull(row.userId) }),
      (data) => tx.audioComment.createMany({ data: data as never[], skipDuplicates: true }));
    await insert("attachments", rowsFor("attachments"), (row) => inSongs(row) && fileIn(row.fileUrl, `/uploads/songs/${row.songId}/`),
      (row) => ({ ...row, fileSizeBytes: big(row.fileSizeBytes) }),
      (data) => tx.songAttachment.createMany({ data: data as never[], skipDuplicates: true }));
    await insert("stems", rowsFor("stems"), (row) => inSongs(row) && fileIn(row.fileUrl, `/uploads/audio/${row.songId}/`),
      (row) => ({
        ...row,
        fileSizeBytes: big(row.fileSizeBytes),
        originalFileUrl: fileIn(row.originalFileUrl, `/uploads/audio/${row.songId}/`) ? row.originalFileUrl : null,
      }),
      (data) => tx.songStem.createMany({ data: data as never[], skipDuplicates: true }));
    await insert("scores", rowsFor("scores"), (row) => inSongs(row) && row.data !== null && row.data !== undefined,
      (row) => ({ ...row, createdByUserId: userOrNull(row.createdByUserId) }),
      (data) => tx.songScore.createMany({ data: data as never[], skipDuplicates: true }));
    await insert("parts", rowsFor("parts"), inSongs,
      (row) => ({ ...row, updatedByUserId: userOrNull(row.updatedByUserId) }),
      (data) => tx.songPart.createMany({ data: data as never[], skipDuplicates: true }));
    const threads = await insert("threads", rowsFor("threads"), inSongs,
      (row) => ({ ...row, createdByUserId: userOrNull(row.createdByUserId) }),
      (data) => tx.discussionThread.createMany({ data: data as never[], skipDuplicates: true }));
    const threadIds = new Set((await tx.discussionThread.findMany({
      where: { id: { in: threads.map((row) => String(row.id)) }, songId: { in: Array.from(songIds) } },
      select: { id: true },
    })).map((row) => row.id));
    await insert("posts", rowsFor("posts"), (row) => threadIds.has(str(row.threadId) ?? ""),
      (row) => ({ ...row, createdByUserId: userOrNull(row.createdByUserId) }),
      (data) => tx.discussionPost.createMany({ data: data as never[], skipDuplicates: true }));

    // 4. Setlist dependents
    await insert("setlistItems", rowsFor("setlistItems"), (row) => inSetlists(row) && inSongs(row), (row) => row,
      (data) => tx.setlistItem.createMany({ data: data as never[], skipDuplicates: true }));
    await insert("guestAccess", rowsFor("guestAccess"), (row) => inSetlists(row) && guestMemberIds.has(str(row.memberId) ?? ""), (row) => row,
      (data) => tx.guestSetlistAccess.createMany({ data: data as never[], skipDuplicates: true }));
    await insert("rehearsalNotes", rowsFor("rehearsalNotes"), (row) => inSetlists(row) && inSongs(row),
      (row) => ({ ...row, updatedByUserId: userOrActor(row.updatedByUserId) }),
      (data) => tx.setlistRehearsalNote.createMany({ data: data as never[], skipDuplicates: true }));
    await insert("rehearsalTasks", rowsFor("rehearsalTasks"), inSetlists,
      (row) => ({
        ...row,
        songId: inSongs(row) ? row.songId : null,
        updatedByUserId: userOrActor(row.updatedByUserId),
        assigneeUserId: userOrNull(row.assigneeUserId),
      }),
      (data) => tx.setlistRehearsalTask.createMany({ data: data as never[], skipDuplicates: true }));
    await insert("kanbanTasks", rowsFor("kanbanTasks"),
      (row) => (!row.songId || inSongs(row)) && (!row.setlistId || inSetlists(row)),
      (row) => ({ ...row, bandId, updatedByUserId: userOrActor(row.updatedByUserId) }),
      (data) => tx.kanbanTask.createMany({ data: data as never[], skipDuplicates: true }));

    // 5. Event dependents
    await insert("availabilities", rowsFor("availabilities"), (row) => inEvents(row) && Boolean(userOrNull(row.userId)), (row) => row,
      (data) => tx.eventAvailability.createMany({ data: data as never[], skipDuplicates: true }));
    await insert("eventLogs", rowsFor("eventLogs"), inEvents,
      (row) => ({ ...row, updatedByUserId: userOrNull(row.updatedByUserId) }),
      (data) => tx.eventLog.createMany({ data: data as never[], skipDuplicates: true }));
    await insert("eventLogSongs", rowsFor("eventLogSongs"), (row) => inEvents(row) && inSongs(row), (row) => row,
      (data) => tx.eventLogSong.createMany({ data: data as never[], skipDuplicates: true }));
    await insert("attendance", rowsFor("attendance"), (row) => inEvents(row) && Boolean(userOrNull(row.userId)), (row) => row,
      (data) => tx.eventAttendance.createMany({ data: data as never[], skipDuplicates: true }));
    // Rider links: event links are restored with their event; general links (no event) were never deleted.
    const currentShareIds = new Set(current.riderShares.filter((share) => !share.eventId).map((share) => share.id));
    await insert("riderShares", rowsFor("riderShares"), (row) => inEvents(row) && !currentShareIds.has(String(row.id)),
      (row) => ({ ...row, bandId, createdByUserId: userOrNull(row.createdByUserId) }),
      (data) => tx.riderShare.createMany({ data: data as never[], skipDuplicates: true }));

    // 6. Keep links of rows a restore never deletes (they were set to NULL by the cascade above).
    for (const idea of current.ideas) {
      if (idea.songId && songIds.has(idea.songId)) await tx.idea.update({ where: { id: idea.id }, data: { songId: idea.songId } });
    }
    for (const transaction of current.transactions) {
      if (transaction.eventId && eventIds.has(transaction.eventId)) {
        await tx.financeTransaction.update({ where: { id: transaction.id }, data: { eventId: transaction.eventId } });
      }
    }
    for (const invoice of current.invoices) {
      if (invoice.eventId && eventIds.has(invoice.eventId)) await tx.invoice.update({ where: { id: invoice.id }, data: { eventId: invoice.eventId } });
    }
  }, { timeout: 120_000 });

  return { restored, skipped, keptFromCurrent };
}

/* -------------------------------------------------------------------------- */
/* Files on disk                                                              */
/* -------------------------------------------------------------------------- */

export function getBackupDir(): string {
  return path.resolve(process.env.BACKUP_DIR ?? path.join(process.cwd(), "backups"));
}

/** Writes a daily JSON backup and removes files older than the retention period. */
export async function writeScheduledBackup(bandId: string, dateKey: string): Promise<string | null> {
  const snapshot = await buildBandSnapshot(bandId);
  if (!snapshot) return null;
  const directory = path.join(getBackupDir(), bandId);
  await mkdir(directory, { recursive: true });
  const file = path.join(directory, `${dateKey}.json`);
  await writeFile(file, JSON.stringify(snapshot));

  const retentionDays = Math.max(1, Number(process.env.BACKUP_RETENTION_DAYS ?? 14) || 14);
  const cutoff = Date.now() - retentionDays * 86_400_000;
  for (const name of await readdir(directory)) {
    const full = path.join(directory, name);
    const info = await stat(full).catch(() => null);
    if (info && info.mtimeMs < cutoff && name.endsWith(".json")) {
      await unlink(full).catch(() => undefined);
    }
  }
  return file;
}

export async function listBackups(bandId: string): Promise<Array<{ name: string; size: number; createdAt: string }>> {
  const directory = path.join(getBackupDir(), bandId);
  const names = await readdir(directory).catch(() => [] as string[]);
  const entries = await Promise.all(names.filter((name) => /^\d{4}-\d{2}-\d{2}\.json$/.test(name)).map(async (name) => {
    const info = await stat(path.join(directory, name));
    return { name, size: info.size, createdAt: info.mtime.toISOString() };
  }));
  return entries.sort((a, b) => b.name.localeCompare(a.name));
}

/** Removes the nightly backups of a band (after the band was deleted). */
export async function deleteBandBackups(bandId: string): Promise<void> {
  if (!/^[0-9a-f-]{36}$/i.test(bandId)) return;
  const { rm } = await import("node:fs/promises");
  await rm(path.join(getBackupDir(), bandId), { recursive: true, force: true }).catch(() => undefined);
}
