import { z } from "zod";
import { prisma } from "@/lib/prisma";
import { AuthError } from "@/lib/auth";

const text = (max: number) => z.string().trim().max(max).nullable().optional().transform((value) => (value === undefined ? undefined : value || null));

/** Venues, promoters and agencies of a band. */
export const contactSchema = z.object({
  kind: z.enum(["venue", "promoter", "agency", "other"]).default("promoter"),
  name: z.string().trim().min(1, "Bitte einen Namen angeben.").max(160),
  contactPerson: text(120),
  street: text(120),
  zip: text(16),
  city: text(80),
  country: text(60),
  email: text(200),
  phone: text(60),
  vatId: text(20),
  notes: text(3000),
});

export async function assertContactsInBand(bandId: string, ids: Array<string | null | undefined>): Promise<void> {
  const wanted = [...new Set(ids.filter((id): id is string => Boolean(id)))];
  if (wanted.length && (await prisma.bandContact.count({ where: { id: { in: wanted }, bandId } })) !== wanted.length) {
    throw new AuthError("Der Kontakt gehört nicht zu dieser Band.", 400);
  }
}
