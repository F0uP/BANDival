import { createHmac, timingSafeEqual } from "node:crypto";
import { authSecret } from "@/lib/secret-box";

/*
 * One-tap answers from push, ntfy and e-mail: a signed link per person and event. No login needed – the link only
 * allows to answer this one event as this person and expires when the event starts.
 */

export type RsvpStatus = "available" | "maybe" | "unavailable";

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

function signature(eventId: string, userId: string, expires: string): string {
  return createHmac("sha256", authSecret()).update(`rsvp:${eventId}:${userId}:${expires}`).digest("base64url");
}

export function signRsvpToken(eventId: string, userId: string, startsAt: Date): string {
  const expires = Math.floor(startsAt.getTime() / 1000).toString(36);
  return `${eventId}.${userId}.${expires}.${signature(eventId, userId, expires)}`;
}

export function verifyRsvpToken(token: string): { eventId: string; userId: string } | null {
  const [eventId = "", userId = "", expires = "", provided = "", extra] = token.split(".");
  if (extra !== undefined || !UUID.test(eventId) || !UUID.test(userId) || !/^[0-9a-z]{1,10}$/.test(expires)) return null;
  const expected = Buffer.from(signature(eventId, userId, expires));
  const actual = Buffer.from(provided);
  if (expected.length !== actual.length || !timingSafeEqual(expected, actual)) return null;
  return parseInt(expires, 36) * 1000 > Date.now() ? { eventId, userId } : null;
}
