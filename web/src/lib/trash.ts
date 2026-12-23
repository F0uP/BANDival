import { Prisma } from "@/generated/prisma/client";
import { prisma } from "@/lib/prisma";
import { cancelAudioWork, deleteAudioFiles } from "@/lib/audio";
import { HttpError, toJsonSafe } from "@/lib/http";
import { deleteUploadDirectory } from "@/lib/storage";

/*
 * Trash: deleting a song, setlist, event or idea stores a complete copy of its rows (and keeps the files) for
 * 30 days. The live tables stay free of "deleted" flags, so no query can accidentally show deleted data.
 */

export const TRASH_DAYS = 30;
export type TrashKind = "song" | "setlist" | "event" | "idea";

type Tx = Prisma.TransactionClient;
type Row = Record<string, unknown>;
type Snapshot = Record<string, Row[]>;

async function collect(tx: Tx, kind: TrashKind, ids: string[]): Promise<Snapshot> {
  const id = { in: ids };
  switch (kind) {
    case "song": return {
      songs: await tx.song.findMany({ where: { id } }),
      lyricsRevisions: await tx.songLyricsRevision.findMany({ where: { songId: id } }),
      audioVersions: await tx.songAudioVersion.findMany({ where: { songId: id } }),
      audioComments: await tx.audioComment.findMany({ where: { audioVersion: { songId: id } } }),
      attachments: await tx.songAttachment.findMany({ where: { songId: id } }),
      stems: await tx.songStem.findMany({ where: { songId: id } }),
      scores: await tx.songScore.findMany({ where: { songId: id } }),
      parts: await tx.songPart.findMany({ where: { songId: id } }),
      threads: await tx.discussionThread.findMany({ where: { songId: id } }),
      posts: await tx.discussionPost.findMany({ where: { thread: { songId: id } } }),
      setlistItems: await tx.setlistItem.findMany({ where: { songId: id }, orderBy: { position: "asc" } }),
      kanbanTasks: await tx.kanbanTask.findMany({ where: { songId: id } }),
      rehearsalNotes: await tx.setlistRehearsalNote.findMany({ where: { songId: id } }),
      eventLogSongs: await tx.eventLogSong.findMany({ where: { songId: id } }),
      // Rows that survive the deletion and only lose their link.
      linkedRehearsalTasks: await tx.setlistRehearsalTask.findMany({ where: { songId: id }, select: { id: true, songId: true } }),
      linkedIdeas: await tx.idea.findMany({ where: { songId: id }, select: { id: true, songId: true } }),
    };
    case "setlist": return {
      setlists: await tx.setlist.findMany({ where: { id } }),
      setlistItems: await tx.setlistItem.findMany({ where: { setlistId: id }, orderBy: { position: "asc" } }),
      guestAccess: await tx.guestSetlistAccess.findMany({ where: { setlistId: id } }),
      rehearsalNotes: await tx.setlistRehearsalNote.findMany({ where: { setlistId: id } }),
      rehearsalTasks: await tx.setlistRehearsalTask.findMany({ where: { setlistId: id } }),
      kanbanTasks: await tx.kanbanTask.findMany({ where: { setlistId: id } }),
      linkedEvents: await tx.event.findMany({ where: { setlistId: id }, select: { id: true, setlistId: true } }),
    };
    case "event": return {
      events: await tx.event.findMany({ where: { id } }),
      availabilities: await tx.eventAvailability.findMany({ where: { eventId: id } }),
      eventLogs: await tx.eventLog.findMany({ where: { eventId: id } }),
      eventLogSongs: await tx.eventLogSong.findMany({ where: { eventId: id } }),
      attendance: await tx.eventAttendance.findMany({ where: { eventId: id } }),
      riderShares: await tx.riderShare.findMany({ where: { eventId: id } }),
      linkedTransactions: await tx.financeTransaction.findMany({ where: { eventId: id }, select: { id: true, eventId: true } }),
      linkedInvoices: await tx.invoice.findMany({ where: { eventId: id }, select: { id: true, eventId: true } }),
    };
    case "idea": return { ideas: await tx.idea.findMany({ where: { id } }) };
  }
}

/**
 * Moves entities of one band to the trash (one entry – e.g. a whole event series) and deletes the live rows.
 * Returns the trash id for "Rückgängig".
 */
export async function moveToTrash(args: { kind: TrashKind; ids: string[]; bandId: string; title: string; userId: string }): Promise<string> {
  const { kind, ids, bandId } = args;
  if (ids.length === 0) throw new HttpError("Nicht gefunden.", 404);
  return prisma.$transaction(async (tx) => {
    const data = toJsonSafe(await collect(tx, kind, ids)) as Prisma.InputJsonValue;
    const item = await tx.trashItem.create({ data: { bandId, kind, entityId: ids[0], title: args.title.slice(0, 300), data, deletedByUserId: args.userId } });
    const where = { id: { in: ids }, bandId };
    if (kind === "song") {
      // Setlist items restrict song deletion – remove the song from all setlists first.
      await tx.setlistItem.deleteMany({ where: { songId: { in: ids }, setlist: { bandId } } });
      await tx.song.deleteMany({ where });
    } else if (kind === "setlist") await tx.setlist.deleteMany({ where });
    else if (kind === "event") await tx.event.deleteMany({ where });
    else await tx.idea.deleteMany({ where });
    return item.id;
  }, { timeout: 30_000 });
}

/** Restores an entry. References to things deleted in the meantime (people, albums, songs …) are dropped. */
export async function restoreFromTrash(trashId: string, bandId: string): Promise<{ kind: TrashKind; entityId: string; title: string }> {
  return prisma.$transaction(async (tx) => {
    const item = await tx.trashItem.findFirst({ where: { id: trashId, bandId } });
    if (!item) throw new HttpError("Der Eintrag ist nicht mehr im Papierkorb.", 404);
    const data = item.data as unknown as Snapshot;
    const rows = (key: string): Row[] => data[key] ?? [];
    const idsOf = (key: string, field: string) => [...new Set(rows(key).map((row) => row[field]).filter((value): value is string => typeof value === "string"))];

    const userFields = ["createdBy", "createdByUserId", "updatedByUserId", "assigneeUserId", "userId"];
    const userIds = [...new Set(Object.values(data).flat().flatMap((row) => userFields.map((field) => row[field])).filter((value): value is string => typeof value === "string"))];
    const users = new Set((await tx.appUser.findMany({ where: { id: { in: userIds } }, select: { id: true } })).map((user) => user.id));
    /** Clears references to deleted accounts; converts BigInt columns back. */
    const clean = (row: Row): Row => {
      const out: Row = { ...row };
      for (const field of userFields) if (typeof out[field] === "string" && !users.has(out[field] as string)) out[field] = null;
      if (typeof out.fileSizeBytes === "string") out.fileSizeBytes = BigInt(out.fileSizeBytes);
      for (const [key, value] of Object.entries(out)) if (value === null && key === "data") delete out[key];
      return out;
    };
    const withUser = (key: string) => rows(key).filter((row) => users.has(String(row.userId))).map(clean);
    const all = (key: string) => rows(key).map(clean);
    const alive = async (model: "song" | "setlist" | "event" | "album" | "tour" | "bandContact", ids: string[]) => {
      const delegate = tx[model] as unknown as { findMany(args: object): Promise<Array<{ id: string }>> };
      return new Set((await delegate.findMany({ where: { id: { in: ids }, bandId }, select: { id: true } })).map((row) => row.id));
    };
    const keep = (set: Set<string>, value: unknown) => (typeof value === "string" && set.has(value) ? value : null);
    const many = { skipDuplicates: true } as const;

    if (item.kind === "song") {
      const albums = await alive("album", idsOf("songs", "albumId"));
      await tx.song.createMany({ data: all("songs").map((row) => ({ ...row, bandId, albumId: keep(albums, row.albumId) })) as never[], ...many });
      await tx.songLyricsRevision.createMany({ data: all("lyricsRevisions") as never[], ...many });
      await tx.songAudioVersion.createMany({ data: all("audioVersions") as never[], ...many });
      await tx.audioComment.createMany({ data: all("audioComments") as never[], ...many });
      await tx.songAttachment.createMany({ data: all("attachments") as never[], ...many });
      await tx.songStem.createMany({ data: all("stems") as never[], ...many });
      await tx.songScore.createMany({ data: all("scores") as never[], ...many });
      await tx.songPart.createMany({ data: all("parts") as never[], ...many });
      await tx.discussionThread.createMany({ data: all("threads") as never[], ...many });
      await tx.discussionPost.createMany({ data: all("posts") as never[], ...many });
      const setlists = await alive("setlist", [...idsOf("setlistItems", "setlistId"), ...idsOf("kanbanTasks", "setlistId"), ...idsOf("rehearsalNotes", "setlistId")]);
      for (const row of all("setlistItems")) if (setlists.has(String(row.setlistId))) await insertSetlistItem(tx, row);
      await tx.kanbanTask.createMany({ data: all("kanbanTasks").filter((row) => !row.setlistId || setlists.has(String(row.setlistId))).map((row) => ({ ...row, bandId })) as never[], ...many });
      await tx.setlistRehearsalNote.createMany({ data: all("rehearsalNotes").filter((row) => setlists.has(String(row.setlistId))) as never[], ...many });
      const events = await alive("event", idsOf("eventLogSongs", "eventId"));
      await tx.eventLogSong.createMany({ data: all("eventLogSongs").filter((row) => events.has(String(row.eventId))) as never[], ...many });
      for (const row of rows("linkedRehearsalTasks")) await tx.setlistRehearsalTask.updateMany({ where: { id: String(row.id), songId: null }, data: { songId: String(row.songId) } });
      for (const row of rows("linkedIdeas")) await tx.idea.updateMany({ where: { id: String(row.id), bandId, songId: null }, data: { songId: String(row.songId) } });
    } else if (item.kind === "setlist") {
      await tx.setlist.createMany({ data: all("setlists").map((row) => ({ ...row, bandId })) as never[], ...many });
      const songs = await alive("song", [...idsOf("setlistItems", "songId"), ...idsOf("rehearsalNotes", "songId"), ...idsOf("rehearsalTasks", "songId"), ...idsOf("kanbanTasks", "songId")]);
      await tx.setlistItem.createMany({ data: all("setlistItems").filter((row) => songs.has(String(row.songId))).map((row, index) => ({ ...row, position: index + 1 })) as never[], ...many });
      const guests = new Set((await tx.bandMember.findMany({ where: { bandId, role: "guest", id: { in: idsOf("guestAccess", "memberId") } }, select: { id: true } })).map((member) => member.id));
      await tx.guestSetlistAccess.createMany({ data: rows("guestAccess").filter((row) => guests.has(String(row.memberId))) as never[], ...many });
      await tx.setlistRehearsalNote.createMany({ data: all("rehearsalNotes").filter((row) => songs.has(String(row.songId))) as never[], ...many });
      await tx.setlistRehearsalTask.createMany({ data: all("rehearsalTasks").map((row) => ({ ...row, songId: keep(songs, row.songId) })) as never[], ...many });
      await tx.kanbanTask.createMany({ data: all("kanbanTasks").filter((row) => !row.songId || songs.has(String(row.songId))).map((row) => ({ ...row, bandId })) as never[], ...many });
      for (const row of rows("linkedEvents")) await tx.event.updateMany({ where: { id: String(row.id), bandId, setlistId: null }, data: { setlistId: String(row.setlistId) } });
    } else if (item.kind === "event") {
      const setlists = await alive("setlist", idsOf("events", "setlistId"));
      const tours = await alive("tour", idsOf("events", "tourId"));
      const contacts = await alive("bandContact", [...idsOf("events", "venueContactId"), ...idsOf("events", "promoterContactId")]);
      await tx.event.createMany({
        data: all("events").map((row) => ({
          ...row, bandId, setlistId: keep(setlists, row.setlistId), tourId: keep(tours, row.tourId),
          venueContactId: keep(contacts, row.venueContactId), promoterContactId: keep(contacts, row.promoterContactId),
        })) as never[],
        ...many,
      });
      await tx.eventAvailability.createMany({ data: withUser("availabilities") as never[], ...many });
      await tx.eventLog.createMany({ data: all("eventLogs") as never[], ...many });
      const songs = await alive("song", idsOf("eventLogSongs", "songId"));
      await tx.eventLogSong.createMany({ data: all("eventLogSongs").filter((row) => songs.has(String(row.songId))) as never[], ...many });
      await tx.eventAttendance.createMany({ data: withUser("attendance") as never[], ...many });
      await tx.riderShare.createMany({ data: all("riderShares").map((row) => ({ ...row, bandId })) as never[], ...many });
      for (const row of rows("linkedTransactions")) await tx.financeTransaction.updateMany({ where: { id: String(row.id), bandId, eventId: null }, data: { eventId: String(row.eventId) } });
      for (const row of rows("linkedInvoices")) await tx.invoice.updateMany({ where: { id: String(row.id), bandId, eventId: null }, data: { eventId: String(row.eventId) } });
    } else {
      const songs = await alive("song", idsOf("ideas", "songId"));
      await tx.idea.createMany({ data: all("ideas").map((row) => ({ ...row, bandId, songId: keep(songs, row.songId) })) as never[], ...many });
    }
    await tx.trashItem.delete({ where: { id: item.id } });
    return { kind: item.kind as TrashKind, entityId: item.entityId, title: item.title };
  }, { timeout: 30_000 });
}

/** Puts a song back into a setlist at its old position (the following songs move down by one). */
async function insertSetlistItem(tx: Tx, row: Row): Promise<void> {
  const setlistId = String(row.setlistId);
  const items = await tx.setlistItem.findMany({ where: { setlistId }, orderBy: { position: "asc" }, select: { id: true } });
  const position = Math.min(Math.max(1, Number(row.position) || 1), items.length + 1);
  // (setlistId, position) is unique: move everything out of the way before renumbering.
  await tx.setlistItem.updateMany({ where: { setlistId }, data: { position: { increment: 1_000_000 } } });
  for (const [index, item] of items.entries()) {
    await tx.setlistItem.update({ where: { id: item.id }, data: { position: index + 1 < position ? index + 1 : index + 2 } });
  }
  await tx.setlistItem.create({ data: { ...row, position } as never });
}

/** Deletes an entry for good, including its files. */
export async function purgeTrashItem(item: { id: string; kind: string; data: Prisma.JsonValue }): Promise<void> {
  const data = item.data as unknown as Snapshot;
  await prisma.trashItem.deleteMany({ where: { id: item.id } });
  if (item.kind === "song") {
    for (const audio of data.audioVersions ?? []) await cancelAudioWork("audio", String(audio.id)).catch(() => undefined);
    for (const song of data.songs ?? []) {
      await deleteUploadDirectory("audio", String(song.id));
      await deleteUploadDirectory("songs", String(song.id));
    }
  } else if (item.kind === "idea") {
    for (const idea of data.ideas ?? []) {
      await cancelAudioWork("idea", String(idea.id)).catch(() => undefined);
      await deleteAudioFiles(idea as { fileUrl: string | null; originalFileUrl?: string | null });
    }
  }
}

/** Housekeeping: removes entries older than 30 days. */
export async function purgeExpiredTrash(now: Date): Promise<number> {
  const expired = await prisma.trashItem.findMany({ where: { deletedAt: { lt: new Date(now.getTime() - TRASH_DAYS * 86_400_000) } }, take: 200 });
  for (const item of expired) await purgeTrashItem(item);
  return expired.length;
}
