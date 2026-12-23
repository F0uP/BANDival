import type { Metadata } from "next";
import { RsvpLinkScreen } from "@/components/events/rsvp-link";
import { loadRsvpLink } from "@/lib/rsvp";

export const metadata: Metadata = { title: "Zusage", robots: { index: false, follow: false }, referrer: "no-referrer" };

/** Landing page of the answer links in e-mails. The answer is stored by the page's script, not by opening the URL. */
export default async function RsvpPage({ params, searchParams }: { params: Promise<{ token: string }>; searchParams: Promise<{ s?: string }> }) {
  const [{ token }, { s }] = await Promise.all([params, searchParams]);
  const link = await loadRsvpLink(token);
  return (
    <RsvpLinkScreen
      token={token}
      requested={s === "available" || s === "maybe" || s === "unavailable" ? s : null}
      event={link ? { title: link.event.title, kind: link.event.kind, startsAt: link.event.startsAt.toISOString(), venueLabel: link.event.venueLabel, bandName: link.event.band.name, timezone: link.event.band.timezone } : null}
      initialStatus={link?.status ?? null}
      initialNote={link?.note ?? ""}
    />
  );
}
