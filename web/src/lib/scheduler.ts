import { prisma } from "@/lib/prisma";
import { AvailabilityIndex, eventInterval, loadAvailabilityContext } from "@/lib/availability";
import { writeScheduledBackup } from "@/lib/backup";
import { claimJob } from "@/lib/jobs";
import { syncStaleSources } from "@/lib/calendar-sync";
import { dateKeyInZone, isoWeekday, timeInZone } from "@/lib/dates";
import { getAppBaseUrl, isMailConfigured, sendMail } from "@/lib/mailer";
import { deliver, translatorFor, userLocale } from "@/lib/notifications";
import { intlLocaleOf, type Locale } from "@/lib/i18n/core";
import { HEARTBEAT_KEY } from "@/lib/server-status";
import { refreshOpenStemJobs } from "@/lib/stem-separation";
import { purgeExpiredTrash } from "@/lib/trash";

const INTERVAL_MS = 5 * 60 * 1000;
const KIND_LABEL: Record<string, string> = { rehearsal: "Probe", gig: "Gig", meeting: "Meeting", other: "Termin" };

function when(date: Date, timeZone: string, locale: Locale = "de"): string {
  return date.toLocaleString(intlLocaleOf(locale), { timeZone, weekday: "short", day: "numeric", month: "short", hour: "2-digit", minute: "2-digit" });
}

/** Reminder 24 h before an event + nudge for missing answers 72 h before. */
async function eventReminders(now: Date) {
  const events = await prisma.event.findMany({
    where: {
      startsAt: { gt: now, lt: new Date(now.getTime() + 72 * 3600_000) },
      status: { notIn: ["cancelled", "availability_template"] },
    },
    include: {
      band: { select: { id: true, timezone: true, members: { where: { role: { not: "guest" } }, select: { userId: true } } } },
      availabilities: { select: { userId: true, status: true, note: true } },
    },
  });

  for (const event of events) {
    const timeZone = event.band.timezone;
    const userIds = event.band.members.map((member) => member.userId);
    const hoursUntil = (event.startsAt.getTime() - now.getTime()) / 3600_000;
    const preferences = await prisma.notificationPreference.findMany({ where: { bandId: event.bandId, userId: { in: userIds } } });
    const remindersOff = new Set(preferences.filter((preference) => !preference.remindersEnabled).map((preference) => preference.userId));
    const { dayEntries, blocks } = await loadAvailabilityContext(userIds, eventInterval(event));
    const index = new AvailabilityIndex(dayEntries, blocks, timeZone);
    const explicit = new Map(event.availabilities.map((entry) => [entry.userId, entry]));
    // Labels are composed per recipient language (see render below).
    const label = (t: (text: string) => string) => `${t(KIND_LABEL[event.kind] ?? "Termin")}: ${event.title}`;
    const place = event.venueLabel ? ` · ${event.venueLabel}` : "";
    const { start, end } = eventInterval(event);

    for (const userId of userIds) {
      if (remindersOff.has(userId)) continue;
      const status = index.resolveWindow(userId, start, end, explicit.get(userId) ?? null).status;

      if (hoursUntil <= 24 && status !== "unavailable" && (await claimJob(`reminder:${event.id}:${userId}:${event.startsAt.getTime()}`))) {
        await deliver([userId], {
          bandId: event.bandId,
          kind: "reminder",
          type: "event_reminder",
          title: `Erinnerung – ${label((text) => text)}`,
          body: `${when(event.startsAt, timeZone)}${place}`,
          render: (t, locale) => ({ title: t("Erinnerung – {0}", { 0: label(t) }), body: `${when(event.startsAt, timeZone, locale)}${place}` }),
          payload: { eventId: event.id },
          rsvp: { eventId: event.id, startsAt: event.startsAt },
        });
      } else if (hoursUntil > 24 && status === null && (await claimJob(`nudge:${event.id}:${userId}:${event.startsAt.getTime()}`))) {
        await deliver([userId], {
          bandId: event.bandId,
          kind: "reminder",
          type: "event_rsvp_nudge",
          title: `Kannst du? ${label((text) => text)}`,
          body: `${when(event.startsAt, timeZone)} – bitte sag kurz zu oder ab.`,
          render: (t, locale) => ({ title: t("Kannst du? {0}", { 0: label(t) }), body: t("{0} – bitte sag kurz zu oder ab.", { 0: when(event.startsAt, timeZone, locale) }) }),
          payload: { eventId: event.id },
          rsvp: { eventId: event.id, startsAt: event.startsAt },
        });
      }
    }
  }
}

/** Weekly e-mail digest (Mondays 8–10 h band time) for members who enabled it. */
async function weeklyDigest(now: Date) {
  if (!isMailConfigured()) return;
  const preferences = await prisma.notificationPreference.findMany({
    where: { digestEnabled: true },
    include: { user: { select: { email: true, displayName: true, locale: true } } },
  });
  for (const preference of preferences) {
    const band = await prisma.band.findUnique({ where: { id: preference.bandId }, select: { id: true, name: true, timezone: true } });
    if (!band) continue;
    // Only current, non-guest members get the digest (preferences survive leaving the band; guests must not
    // see the band calendar).
    const membership = await prisma.bandMember.findFirst({
      where: { bandId: band.id, userId: preference.userId, role: { not: "guest" } },
      select: { id: true },
    });
    if (!membership) continue;
    const today = dateKeyInZone(now, band.timezone);
    const hour = Number(timeInZone(now, band.timezone).slice(0, 2));
    if (isoWeekday(today) !== 1 || hour < 8 || hour > 10) continue;
    if (!(await claimJob(`digest:${band.id}:${preference.userId}:${today}`))) continue;

    const weekAhead = new Date(now.getTime() + 7 * 86_400_000);
    const [events, tasks, songs] = await Promise.all([
      prisma.event.findMany({
        where: { bandId: band.id, startsAt: { gte: now, lt: weekAhead }, status: { notIn: ["cancelled", "availability_template"] } },
        orderBy: { startsAt: "asc" },
      }),
      prisma.kanbanTask.count({ where: { bandId: band.id, status: { not: "done" } } }),
      prisma.song.findMany({ where: { bandId: band.id, createdAt: { gte: new Date(now.getTime() - 7 * 86_400_000) } }, select: { title: true } }),
    ]);

    const locale = userLocale(preference.user.locale);
    const t = translatorFor(locale);
    const lines = [
      t("Hallo {name}, das steht diese Woche bei {band} an:", { name: preference.user.displayName, band: band.name }),
      events.length
        ? events.map((event) => `• ${when(event.startsAt, band.timezone, locale)} – ${t(KIND_LABEL[event.kind] ?? "Termin")}: ${event.title}${event.venueLabel ? ` (${event.venueLabel})` : ""}`).join("\n")
        : t("• Keine Termine in den nächsten 7 Tagen."),
      t("Offene Aufgaben: {count}", { count: tasks }),
      songs.length ? t("Neue Songs: {titles}", { titles: songs.map((song) => song.title).join(", ") }) : "",
    ].filter(Boolean);

    await sendMail({
      to: preference.user.email,
      subject: t("Wochenüberblick {band}", { band: band.name }),
      text: lines.join("\n\n"),
      action: { label: t("Bandival öffnen"), url: `${getAppBaseUrl()}/app` },
    });
  }
}

/** Books monthly recurring transactions (e.g. rehearsal room rent). */
async function recurringTransactions(now: Date) {
  const recurring = await prisma.recurringTransaction.findMany({ where: { active: true }, include: { band: { select: { timezone: true } } } });
  for (const entry of recurring) {
    const today = dateKeyInZone(now, entry.band.timezone);
    const month = today.slice(0, 7);
    const day = Number(today.slice(8, 10));
    const lastDay = new Date(Date.UTC(Number(month.slice(0, 4)), Number(month.slice(5, 7)), 0)).getUTCDate();
    if (entry.lastRunMonth === month || day < Math.min(entry.dayOfMonth, lastDay)) continue;
    // Not before the chosen first booking ("Erste Buchung").
    if (entry.startMonth && month < entry.startMonth) continue;
    if (!(await claimJob(`recurring:${entry.id}:${month}`))) continue;
    const bookingDay = String(Math.min(entry.dayOfMonth, lastDay)).padStart(2, "0");
    await prisma.$transaction([
      prisma.financeTransaction.create({
        data: {
          bandId: entry.bandId,
          date: new Date(`${month}-${bookingDay}T00:00:00.000Z`),
          amountCents: entry.amountCents,
          category: entry.category,
          description: entry.description,
          recurringId: entry.id,
        },
      }),
      prisma.recurringTransaction.update({ where: { id: entry.id }, data: { lastRunMonth: month } }),
    ]);
  }
}

/** Daily JSON backups at night (band time). */
async function nightlyBackups(now: Date) {
  if (process.env.BACKUP_ENABLED === "false") return;
  const bands = await prisma.band.findMany({ select: { id: true, timezone: true } });
  for (const band of bands) {
    const hour = Number(timeInZone(now, band.timezone).slice(0, 2));
    if (hour < 3 || hour > 5) continue;
    const today = dateKeyInZone(now, band.timezone);
    if (!(await claimJob(`backup:${band.id}:${today}`))) continue;
    await writeScheduledBackup(band.id, today).catch((error) => console.error("[backup]", error));
  }
}

async function housekeeping(now: Date) {
  const monthAgo = new Date(now.getTime() - 30 * 86_400_000);
  await Promise.all([
    prisma.authSession.deleteMany({ where: { OR: [{ expiresAt: { lt: now } }, { revokedAt: { lt: monthAgo } }] } }),
    prisma.userToken.deleteMany({ where: { expiresAt: { lt: monthAgo } } }),
    prisma.jobLog.deleteMany({ where: { createdAt: { lt: new Date(now.getTime() - 120 * 86_400_000) } } }),
    prisma.notification.deleteMany({ where: { readAt: { lt: new Date(now.getTime() - 180 * 86_400_000) } } }),
    prisma.authRateLimit.deleteMany({ where: { updatedAt: { lt: monthAgo } } }),
  ]);
}

async function heartbeat(now: Date) {
  const value = String(now.getTime());
  await prisma.appSetting.upsert({ where: { key: HEARTBEAT_KEY }, create: { key: HEARTBEAT_KEY, value }, update: { value } });
}

async function calendarSync() {
  const sources = await prisma.calendarSource.findMany({ where: { kind: "ics_url", enabled: true }, select: { userId: true }, distinct: ["userId"] });
  await syncStaleSources(sources.map((source) => source.userId));
}

let running = false;
let calendarRunning = false;

/**
 * Calendar imports talk to foreign servers – they run detached with their own guard so a slow or hanging
 * calendar server can never block reminders, backups or recurring bookings.
 */
function startCalendarSync(): void {
  if (calendarRunning) return;
  calendarRunning = true;
  calendarSync()
    .catch((error) => console.error("[scheduler:calendar]", error))
    .finally(() => { calendarRunning = false; });
}

export async function runScheduledJobs(now = new Date()): Promise<void> {
  if (running) return;
  running = true;
  try {
    for (const [name, job] of [
      ["reminders", () => eventReminders(now)],
      ["digest", () => weeklyDigest(now)],
      ["recurring", () => recurringTransactions(now)],
      ["backups", () => nightlyBackups(now)],
      ["calendar", async () => startCalendarSync()],
      ["ai-jobs", () => refreshOpenStemJobs()],
      ["housekeeping", () => housekeeping(now)],
      ["trash", async () => void (await purgeExpiredTrash(now))],
      ["heartbeat", () => heartbeat(now)],
    ] as const) {
      try {
        await job();
      } catch (error) {
        console.error(`[scheduler:${name}]`, error);
      }
    }
  } finally {
    running = false;
  }
}

let started = false;

export function startScheduler(): void {
  if (started || process.env.SCHEDULER_ENABLED === "false") return;
  started = true;
  setTimeout(() => void runScheduledJobs(), 60_000).unref?.();
  setInterval(() => void runScheduledJobs(), INTERVAL_MS).unref?.();
  console.log("[scheduler] started");
}
