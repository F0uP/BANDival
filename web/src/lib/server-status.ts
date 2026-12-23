import { execFile } from "node:child_process";
import { access, constants, mkdir, statfs } from "node:fs/promises";
import { promisify } from "node:util";
import { prisma } from "@/lib/prisma";
import { aiConfig, stemSeparationConfig } from "@/lib/ai";
import { getBackupDir } from "@/lib/backup";
import { getAppBaseUrl, isMailConfigured } from "@/lib/mailer";
import { getUploadRoot } from "@/lib/storage";

const run = promisify(execFile);

export const HEARTBEAT_KEY = "scheduler.heartbeat";

export type CheckState = "ok" | "warning" | "error" | "off";
export type StatusCheck = { id: string; state: CheckState; detail: string | null };

async function attempt(id: string, check: () => Promise<{ state: CheckState; detail?: string | null }>): Promise<StatusCheck> {
  try {
    const result = await check();
    return { id, state: result.state, detail: result.detail ?? null };
  } catch (error) {
    return { id, state: "error", detail: error instanceof Error ? error.message.split("\n")[0].slice(0, 200) : null };
  }
}

/** Free space and write access of a data directory. */
async function directory(path: string): Promise<{ state: CheckState; detail: string }> {
  await mkdir(path, { recursive: true });
  await access(path, constants.W_OK);
  const stats = await statfs(path);
  const free = stats.bavail * stats.bsize;
  return { state: free < 2 * 1024 ** 3 ? "warning" : "ok", detail: `${(free / 1024 ** 3).toFixed(1)} GB` };
}

/** Self-test for instance administrators – never contains secrets. */
export async function collectServerStatus() {
  const base = getAppBaseUrl();
  const checks = await Promise.all([
    attempt("database", async () => {
      const [row] = await prisma.$queryRaw<Array<{ size: bigint | number }>>`SELECT pg_database_size(current_database()) AS size`;
      return { state: "ok", detail: `${(Number(row?.size ?? 0) / 1024 ** 2).toFixed(0)} MB` };
    }),
    attempt("scheduler", async () => {
      if (process.env.SCHEDULER_ENABLED === "false") return { state: "off" };
      const row = await prisma.appSetting.findUnique({ where: { key: HEARTBEAT_KEY } });
      if (!row) return { state: "warning" };
      const minutes = Math.round((Date.now() - Number(row.value)) / 60_000);
      return { state: minutes > 20 ? "error" : "ok", detail: `${minutes} min` };
    }),
    attempt("https", async () => ({ state: base.startsWith("https://") ? "ok" : "warning", detail: base })),
    attempt("mail", async () => ({ state: isMailConfigured() ? "ok" : "off", detail: isMailConfigured() ? process.env.SMTP_HOST : null })),
    attempt("push", async () => ({ state: "ok", detail: String(await prisma.pushSubscription.count()) })),
    attempt("ffmpeg", async () => {
      const { stdout } = await run(process.env.FFMPEG_PATH?.trim() || "ffmpeg", ["-version"], { timeout: 5000, windowsHide: true });
      return { state: "ok", detail: stdout.split("\n")[0].replace(/^ffmpeg version (\S+).*/, "$1").trim() };
    }),
    attempt("uploads", () => directory(getUploadRoot())),
    attempt("backups", async () => (process.env.BACKUP_ENABLED === "false" ? { state: "off" } : directory(getBackupDir()))),
    attempt("ai", async () => {
      const config = aiConfig();
      return config ? { state: "ok", detail: `${config.provider} · ${config.model}` } : { state: "off" };
    }),
    attempt("stems", async () => {
      const config = stemSeparationConfig();
      if (!config) return { state: "off" };
      const response = await fetch(`${config.url}/health`, { signal: AbortSignal.timeout(4000) });
      return { state: response.ok ? "ok" : "error", detail: `HTTP ${response.status}` };
    }),
  ]);
  const [users, bands, songs, pendingAudio, failedAudio] = await Promise.all([
    prisma.appUser.count(), prisma.band.count(), prisma.song.count(),
    prisma.songAudioVersion.count({ where: { transcodeStatus: "pending" } }),
    prisma.songAudioVersion.count({ where: { transcodeStatus: "failed" } }),
  ]);
  return { version: process.env.BANDIVAL_VERSION ?? "dev", checks, counts: { users, bands, songs, pendingAudio, failedAudio } };
}
