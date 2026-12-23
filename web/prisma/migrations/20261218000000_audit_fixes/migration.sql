-- Audit fixes (idempotent).
-- 1) Deleting an account must not delete shared band data the person merely edited last
--    (board tasks, rehearsal tasks/notes) or invitations they sent: Cascade -> SET NULL.
ALTER TABLE "KanbanTask" ALTER COLUMN "updatedByUserId" DROP NOT NULL;
ALTER TABLE "KanbanTask" DROP CONSTRAINT IF EXISTS "KanbanTask_updatedByUserId_fkey";
ALTER TABLE "KanbanTask" ADD CONSTRAINT "KanbanTask_updatedByUserId_fkey" FOREIGN KEY ("updatedByUserId") REFERENCES "AppUser"("id") ON DELETE SET NULL ON UPDATE CASCADE;

ALTER TABLE "SetlistRehearsalTask" ALTER COLUMN "updatedByUserId" DROP NOT NULL;
ALTER TABLE "SetlistRehearsalTask" DROP CONSTRAINT IF EXISTS "SetlistRehearsalTask_updatedByUserId_fkey";
ALTER TABLE "SetlistRehearsalTask" ADD CONSTRAINT "SetlistRehearsalTask_updatedByUserId_fkey" FOREIGN KEY ("updatedByUserId") REFERENCES "AppUser"("id") ON DELETE SET NULL ON UPDATE CASCADE;

ALTER TABLE "SetlistRehearsalNote" ALTER COLUMN "updatedByUserId" DROP NOT NULL;
ALTER TABLE "SetlistRehearsalNote" DROP CONSTRAINT IF EXISTS "SetlistRehearsalNote_updatedByUserId_fkey";
ALTER TABLE "SetlistRehearsalNote" ADD CONSTRAINT "SetlistRehearsalNote_updatedByUserId_fkey" FOREIGN KEY ("updatedByUserId") REFERENCES "AppUser"("id") ON DELETE SET NULL ON UPDATE CASCADE;

ALTER TABLE "BandInvite" ALTER COLUMN "invitedByUserId" DROP NOT NULL;
ALTER TABLE "BandInvite" DROP CONSTRAINT IF EXISTS "BandInvite_invitedByUserId_fkey";
ALTER TABLE "BandInvite" ADD CONSTRAINT "BandInvite_invitedByUserId_fkey" FOREIGN KEY ("invitedByUserId") REFERENCES "AppUser"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- 2) Recurring transactions: optional first booking month ("YYYY-MM").
ALTER TABLE "RecurringTransaction" ADD COLUMN IF NOT EXISTS "startMonth" TEXT;

-- 3) New events are private: only gigs explicitly marked public appear on the band page / public calendar.
--    (Existing events keep their current visibility.)
ALTER TABLE "Event" ALTER COLUMN "isPublic" SET DEFAULT false;
