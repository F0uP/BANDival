-- QoL features (idempotent): set sections and breaks, address book, trash.
ALTER TABLE "SetlistItem" ADD COLUMN IF NOT EXISTS "sectionLabel" TEXT;
ALTER TABLE "SetlistItem" ADD COLUMN IF NOT EXISTS "breakAfterMinutes" INTEGER;

CREATE TABLE IF NOT EXISTS "BandContact" (
  "id" UUID NOT NULL,
  "bandId" UUID NOT NULL,
  "kind" TEXT NOT NULL DEFAULT 'promoter',
  "name" TEXT NOT NULL,
  "contactPerson" TEXT,
  "street" TEXT,
  "zip" TEXT,
  "city" TEXT,
  "country" TEXT,
  "email" TEXT,
  "phone" TEXT,
  "vatId" TEXT,
  "notes" TEXT,
  "createdAt" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" TIMESTAMPTZ(6) NOT NULL,
  CONSTRAINT "BandContact_pkey" PRIMARY KEY ("id")
);
CREATE INDEX IF NOT EXISTS "BandContact_bandId_name_idx" ON "BandContact"("bandId", "name");
ALTER TABLE "BandContact" DROP CONSTRAINT IF EXISTS "BandContact_bandId_fkey";
ALTER TABLE "BandContact" ADD CONSTRAINT "BandContact_bandId_fkey" FOREIGN KEY ("bandId") REFERENCES "Band"("id") ON DELETE CASCADE ON UPDATE CASCADE;

ALTER TABLE "Event" ADD COLUMN IF NOT EXISTS "venueContactId" UUID;
ALTER TABLE "Event" ADD COLUMN IF NOT EXISTS "promoterContactId" UUID;
ALTER TABLE "Event" DROP CONSTRAINT IF EXISTS "Event_venueContactId_fkey";
ALTER TABLE "Event" ADD CONSTRAINT "Event_venueContactId_fkey" FOREIGN KEY ("venueContactId") REFERENCES "BandContact"("id") ON DELETE SET NULL ON UPDATE CASCADE;
ALTER TABLE "Event" DROP CONSTRAINT IF EXISTS "Event_promoterContactId_fkey";
ALTER TABLE "Event" ADD CONSTRAINT "Event_promoterContactId_fkey" FOREIGN KEY ("promoterContactId") REFERENCES "BandContact"("id") ON DELETE SET NULL ON UPDATE CASCADE;

CREATE TABLE IF NOT EXISTS "TrashItem" (
  "id" UUID NOT NULL,
  "bandId" UUID NOT NULL,
  "kind" TEXT NOT NULL,
  "entityId" UUID NOT NULL,
  "title" TEXT NOT NULL,
  "data" JSONB NOT NULL,
  "deletedByUserId" UUID,
  "deletedAt" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "TrashItem_pkey" PRIMARY KEY ("id")
);
CREATE INDEX IF NOT EXISTS "TrashItem_bandId_deletedAt_idx" ON "TrashItem"("bandId", "deletedAt");
CREATE INDEX IF NOT EXISTS "TrashItem_deletedAt_idx" ON "TrashItem"("deletedAt");
ALTER TABLE "TrashItem" DROP CONSTRAINT IF EXISTS "TrashItem_bandId_fkey";
ALTER TABLE "TrashItem" ADD CONSTRAINT "TrashItem_bandId_fkey" FOREIGN KEY ("bandId") REFERENCES "Band"("id") ON DELETE CASCADE ON UPDATE CASCADE;
