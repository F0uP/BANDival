import { prisma } from "@/lib/prisma";

/** Claims a job key exactly once (works across restarts and multiple instances). */
export async function claimJob(key: string): Promise<boolean> {
  try {
    await prisma.jobLog.create({ data: { key } });
    return true;
  } catch {
    return false;
  }
}
