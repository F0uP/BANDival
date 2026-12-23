import { prisma } from "@/lib/prisma";
import { cancelAudioWork } from "@/lib/audio";
import { deleteBandBackups } from "@/lib/backup";
import { deleteUploadDirectory } from "@/lib/storage";

export type BandFileRefs = { bandId: string; songIds: string[]; albumIds: string[]; audioIds: string[]; stemIds: string[]; ideaIds: string[] };

/** Collects everything on disk that belongs to a band – call BEFORE the database rows are deleted. */
export async function collectBandFiles(bandId: string): Promise<BandFileRefs> {
  const [songs, albums, audio, stems, ideas, trashed] = await Promise.all([
    prisma.song.findMany({ where: { bandId }, select: { id: true } }),
    prisma.album.findMany({ where: { bandId }, select: { id: true } }),
    prisma.songAudioVersion.findMany({ where: { song: { bandId } }, select: { id: true } }),
    prisma.songStem.findMany({ where: { song: { bandId } }, select: { id: true } }),
    prisma.idea.findMany({ where: { bandId }, select: { id: true } }),
    prisma.trashItem.findMany({ where: { bandId, kind: "song" }, select: { entityId: true } }),
  ]);
  return {
    bandId,
    songIds: [...songs.map((row) => row.id), ...trashed.map((row) => row.entityId)],
    albumIds: albums.map((row) => row.id),
    audioIds: audio.map((row) => row.id),
    stemIds: stems.map((row) => row.id),
    ideaIds: ideas.map((row) => row.id),
  };
}

/**
 * Deletes uploads, nightly backups and running conversions of a deleted band (best effort, after the commit).
 * The UI promises that recordings are deleted irrevocably – also a GDPR requirement.
 */
export async function purgeBandFiles(refs: BandFileRefs): Promise<void> {
  for (const id of refs.audioIds) await cancelAudioWork("audio", id).catch(() => undefined);
  for (const id of refs.stemIds) await cancelAudioWork("stem", id).catch(() => undefined);
  for (const id of refs.ideaIds) await cancelAudioWork("idea", id).catch(() => undefined);
  for (const songId of refs.songIds) {
    await deleteUploadDirectory("audio", songId);
    await deleteUploadDirectory("songs", songId);
  }
  for (const albumId of refs.albumIds) await deleteUploadDirectory("albums", albumId);
  await deleteUploadDirectory("ideas", refs.bandId);
  await deleteUploadDirectory("bands", refs.bandId);
  await deleteBandBackups(refs.bandId);
}
