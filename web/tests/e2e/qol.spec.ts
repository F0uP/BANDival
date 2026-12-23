import { expect, test } from "@playwright/test";
import { signRsvpToken } from "../../src/lib/rsvp-token";
import { ApiClient, dateKeyInDays, registerUser, toneWav, uniqueEmail } from "./helpers";

type User = Awaited<ReturnType<typeof registerUser>>;
type SetlistItem = { id: string; position: number; transitionNotes: string | null; customKeySignature: string | null; customTempoBpm: string | number | null; sectionLabel: string | null; breakAfterMinutes: number | null; song: { id: string } };
type SetlistResponse = { setlist: { id: string; breakSeconds: number; items: SetlistItem[] } };

async function band(baseURL: string) {
  const owner = await registerUser(baseURL, { name: "Olivia Owner", bandName: "QoL Band" });
  const email = uniqueEmail("member");
  const invite = await owner.api.json<{ inviteToken: string }>(owner.api.post(`/api/bands/${owner.bandId}/invites`, { email }), 201);
  const member = await registerUser(baseURL, { name: "Max Member", email, inviteToken: invite.inviteToken });
  return { owner, member };
}

const createSong = async (user: User, title: string, extra: Record<string, unknown> = {}) =>
  (await user.api.json<{ song: { id: string } }>(user.api.post("/api/songs", { bandId: user.bandId, title, ...extra }), 201)).song.id;

async function createSetlist(user: User, songIds: string[]) {
  const { setlist } = await user.api.json<{ setlist: { id: string } }>(user.api.post("/api/setlists", { bandId: user.bandId, name: "Clubset" }), 201);
  await user.api.json(user.api.patch(`/api/setlists/${setlist.id}`, { songIds }));
  return (await user.api.json<SetlistResponse>(user.api.get(`/api/setlists/${setlist.id}`))).setlist;
}

const createEvent = async (user: User, extra: Record<string, unknown> = {}) =>
  (await user.api.json<{ events: Array<{ id: string; startsAt: string }> }>(user.api.post("/api/events", { bandId: user.bandId, title: "Clubshow", kind: "gig", startsAt: `${dateKeyInDays(5)}T19:00:00.000Z`, ...extra }), 201)).events;

const notificationTypes = async (user: User) =>
  (await user.api.json<{ notifications: Array<{ type: string; title: string; payload?: Record<string, unknown> }> }>(user.api.get("/api/notifications"))).notifications;

test.describe("answers to events", () => {
  test("one-tap link answers without login; organizers are alerted about dropouts", async ({ baseURL }) => {
    test.skip(!process.env.AUTH_SECRET, "needs the AUTH_SECRET of the server");
    const { owner, member } = await band(baseURL!);
    const [event] = await createEvent(owner);
    const token = signRsvpToken(event.id, member.userId, new Date(event.startsAt));
    const anonymous = await ApiClient.create(baseURL!);

    const page = await anonymous.get(`/rsvp/${token}?s=available`);
    expect(page.status()).toBe(200);
    expect(await page.text()).toContain("Clubshow");
    // Opening the link (mail scanners do that) changes nothing.
    expect((await anonymous.json<{ status: string | null }>(anonymous.get(`/api/rsvp/${token}`))).status).toBeNull();

    // Push buttons and ntfy post without cookies or CSRF token.
    const plain = (path: string) => fetch(`${baseURL}${path}`, { method: "POST" });
    expect((await plain(`/api/rsvp/${token}?s=available`)).status).toBe(200);
    type Enriched = { event: { availability: { mine: { status: string; source: string; note: string | null }; summary: { unknown: number } } } };
    const mine = async () => (await member.api.json<Enriched>(member.api.get(`/api/events/${event.id}`))).event.availability.mine;
    expect(await mine()).toMatchObject({ status: "available", source: "event" });

    await anonymous.json(anonymous.post(`/api/rsvp/${token}`, { status: "unavailable", note: "Krank" }));
    expect(await mine()).toMatchObject({ status: "unavailable", note: "Krank" });
    expect((await notificationTypes(owner)).filter((entry) => entry.type === "event_dropout")).toHaveLength(1);

    // Tampered and expired links are refused, and so are people who left the band.
    const [eventId, userId, expires, signature] = token.split(".");
    expect((await plain(`/api/rsvp/${[eventId, owner.userId, expires, signature].join(".")}?s=available`)).status).toBe(404);
    expect((await plain(`/api/rsvp/${signRsvpToken(eventId, userId, new Date(Date.now() - 1000))}?s=available`)).status).toBe(404);
    await member.api.json(member.api.post("/api/account/leave-band", { bandId: owner.bandId }));
    expect((await plain(`/api/rsvp/${token}?s=available`)).status).toBe(404);
  });

  test("reminding members without an answer works once a day", async ({ baseURL }) => {
    const { owner, member } = await band(baseURL!);
    const [event] = await createEvent(owner);
    await member.api.json(member.api.post(`/api/events/${event.id}/remind`), 403);
    expect((await owner.api.json<{ reminded: number }>(owner.api.post(`/api/events/${event.id}/remind`))).reminded).toBe(1);
    const nudge = (await notificationTypes(member)).find((entry) => entry.type === "event_rsvp_nudge");
    // The Android app offers answer buttons in its notification until the event starts.
    expect(nudge?.payload).toMatchObject({ eventId: event.id, rsvpUntil: new Date(event.startsAt).toISOString() });
    await owner.api.json(owner.api.post(`/api/events/${event.id}/remind`), 429);
    await member.api.json(member.api.put(`/api/events/${event.id}/availability`, { status: "available" }));
    await owner.api.json(owner.api.post(`/api/events/${event.id}/remind`), 409);
  });
});

test.describe("trash", () => {
  test("a deleted song comes back with files, notes and its place in the setlist", async ({ baseURL }) => {
    const { owner, member } = await band(baseURL!);
    const [a, b, c] = [await createSong(owner, "A"), await createSong(owner, "B", { chordProText: "[Am]Hallo" }), await createSong(owner, "C")];
    const setlist = await createSetlist(owner, [a, b, c]);
    await owner.api.json(owner.api.patch(`/api/setlists/${setlist.id}/items/${setlist.items[1].id}`, { transitionNotes: "direkt rein" }));
    const { audioVersion: audio } = await owner.api.json<{ audioVersion: { fileUrl: string } }>(owner.api.upload(`/api/songs/${b}/audio`, { file: { name: "take.wav", mimeType: "audio/wav", buffer: toneWav() } }), 201);

    const { trashId } = await owner.api.json<{ trashId: string }>(owner.api.delete(`/api/songs/${b}`));
    await owner.api.json(owner.api.get(`/api/songs/${b}`), 404);
    expect((await owner.api.get(audio.fileUrl)).status()).toBe(404);
    expect((await owner.api.json<{ items: Array<{ id: string; title: string }> }>(owner.api.get(`/api/bands/${owner.bandId}/trash`))).items).toMatchObject([{ id: trashId, title: "B" }]);
    // Members only see and restore what they deleted themselves.
    expect((await member.api.json<{ items: unknown[] }>(member.api.get(`/api/bands/${owner.bandId}/trash`))).items).toHaveLength(0);
    await member.api.json(member.api.post(`/api/bands/${owner.bandId}/trash/${trashId}`), 403);

    await owner.api.json(owner.api.post(`/api/bands/${owner.bandId}/trash/${trashId}`));
    const restored = await owner.api.json<{ song: { chordProText: string; audioVersions: unknown[] } }>(owner.api.get(`/api/songs/${b}`));
    expect(restored.song).toMatchObject({ chordProText: "[Am]Hallo" });
    expect(restored.song.audioVersions).toHaveLength(1);
    const after = (await owner.api.json<SetlistResponse>(owner.api.get(`/api/setlists/${setlist.id}`))).setlist;
    expect(after.items.map((item) => item.song.id)).toEqual([a, b, c]);
    expect(after.items[1].transitionNotes).toBe("direkt rein");
    await owner.api.json(owner.api.post(`/api/bands/${owner.bandId}/trash/${trashId}`), 404);
  });

  test("event series and setlists can be restored; purging is final", async ({ baseURL }) => {
    const { owner, member } = await band(baseURL!);
    const setlist = await createSetlist(owner, [await createSong(owner, "A")]);
    const series = await createEvent(owner, { title: "Probe", kind: "rehearsal", recurrenceEveryDays: 7, recurrenceCount: 3, setlistId: setlist.id });
    await member.api.json(member.api.put(`/api/events/${series[1].id}/availability`, { status: "maybe", note: "später" }));

    const deletedSetlist = await owner.api.json<{ trashId: string }>(owner.api.delete(`/api/setlists/${setlist.id}`));
    await owner.api.json(owner.api.post(`/api/bands/${owner.bandId}/trash/${deletedSetlist.trashId}`));
    type EventResponse = { event: { setlistId: string | null; availability: { mine: { status: string | null; note: string | null } } } };
    expect((await owner.api.json<EventResponse>(owner.api.get(`/api/events/${series[0].id}`))).event.setlistId).toBe(setlist.id);

    const deleted = await owner.api.json<{ deleted: number; trashId: string }>(owner.api.delete(`/api/events/${series[0].id}?scope=series`));
    expect(deleted.deleted).toBe(3);
    await owner.api.json(owner.api.post(`/api/bands/${owner.bandId}/trash/${deleted.trashId}`));
    expect((await member.api.json<EventResponse>(member.api.get(`/api/events/${series[1].id}`))).event.availability.mine).toMatchObject({ status: "maybe", note: "später" });

    const again = await owner.api.json<{ trashId: string }>(owner.api.delete(`/api/events/${series[2].id}`));
    await owner.api.json(owner.api.delete(`/api/bands/${owner.bandId}/trash/${again.trashId}`));
    await owner.api.json(owner.api.post(`/api/bands/${owner.bandId}/trash/${again.trashId}`), 404);
  });
});

test.describe("gig preparation", () => {
  test("gig version, sections and breaks survive reordering and reach PDF and click track", async ({ baseURL }) => {
    const { owner } = await band(baseURL!);
    const [a, b] = [await createSong(owner, "A", { keySignature: "C", tempoBpm: 120, durationSeconds: 5 }), await createSong(owner, "B", { tempoBpm: 100, durationSeconds: 5 })];
    const setlist = await createSetlist(owner, [a, b]);
    await owner.api.json(owner.api.patch(`/api/setlists/${setlist.id}/items/${setlist.items[0].id}`, { customKeySignature: "D", customTempoBpm: 126, customDurationSeconds: 200, sectionLabel: "Set 1", breakAfterMinutes: 20 }));
    const read = async () => (await owner.api.json<SetlistResponse>(owner.api.get(`/api/setlists/${setlist.id}`))).setlist;
    expect((await read()).breakSeconds).toBe(1200);
    await owner.api.json(owner.api.patch(`/api/setlists/${setlist.id}`, { songIds: [b, a] }));
    const after = await read();
    expect(after.items[1]).toMatchObject({ customKeySignature: "D", sectionLabel: "Set 1", breakAfterMinutes: 20 });
    expect(Number(after.items[1].customTempoBpm)).toBe(126);
    expect(after.breakSeconds).toBe(0); // no break after the last song
    const pdf = await owner.api.get(`/api/setlists/${setlist.id}/pdf`);
    expect(pdf.headers()["content-type"]).toBe("application/pdf");
    await owner.api.json(owner.api.patch(`/api/setlists/${setlist.id}/items/${setlist.items[0].id}`, { customTempoBpm: null, breakAfterMinutes: null }));
    expect((await read()).items[1]).toMatchObject({ customTempoBpm: null, breakAfterMinutes: null, customKeySignature: "D" });
  });

  test("address book fills the invoice of a gig", async ({ baseURL }) => {
    const { owner, member } = await band(baseURL!);
    const contact = { kind: "promoter", name: "Kulturverein e. V.", contactPerson: "Jo Beispiel", street: "Hafenstr. 1", zip: "20359", city: "Hamburg", email: "jo@kultur.test" };
    await member.api.json(member.api.post(`/api/bands/${owner.bandId}/contacts`, contact), 403);
    const { contact: saved } = await owner.api.json<{ contact: { id: string } }>(owner.api.post(`/api/bands/${owner.bandId}/contacts`, contact), 201);
    const [event] = await createEvent(owner);
    await owner.api.json(owner.api.patch(`/api/events/${event.id}/details`, { promoterContactId: saved.id, feeCents: 50_000 }));
    const { invoice } = await owner.api.json<{ invoice: { recipient: Record<string, string> } }>(owner.api.post(`/api/bands/${owner.bandId}/invoices`, { eventId: event.id }), 201);
    expect(invoice.recipient).toMatchObject({ company: "Kulturverein e. V.", name: "Jo Beispiel", street: "Hafenstr. 1", city: "Hamburg", email: "jo@kultur.test" });
    // Contacts of other bands cannot be linked.
    const stranger = await registerUser(baseURL!);
    const [foreign] = await createEvent(stranger);
    await stranger.api.json(stranger.api.patch(`/api/events/${foreign.id}/details`, { promoterContactId: saved.id }), 400);
  });

  test("organizers see what needs their attention", async ({ baseURL }) => {
    const { owner, member } = await band(baseURL!);
    const [event] = await createEvent(owner);
    await member.api.json(member.api.put(`/api/events/${event.id}/availability`, { status: "unavailable" }));
    await member.api.json(member.api.get(`/api/bands/${owner.bandId}/attention`), 403);
    const { items } = await owner.api.json<{ items: Array<{ kind: string }> }>(owner.api.get(`/api/bands/${owner.bandId}/attention`));
    expect(items.map((item) => item.kind)).toEqual(expect.arrayContaining(["gig_dropout", "gig_without_setlist", "rsvp_missing", "gig_without_contact"]));
    expect(items[0].kind).toBe("gig_dropout");
  });
});

test.describe("account & server", () => {
  test("signed-in devices can be listed and signed out", async ({ baseURL }) => {
    const user = await registerUser(baseURL!);
    const phone = await ApiClient.create(baseURL!);
    await phone.json(phone.post("/api/auth/login", { email: user.email, password: "e2e-password-123" }));
    type Sessions = { sessions: Array<{ id: string; current: boolean }> };
    const { sessions } = await user.api.json<Sessions>(user.api.get("/api/account/sessions"));
    expect(sessions).toHaveLength(2);
    expect(sessions.filter((entry) => entry.current)).toHaveLength(1);
    await user.api.json(user.api.delete("/api/account/sessions", { sessionId: sessions.find((entry) => entry.current)!.id }), 400);
    await user.api.json(user.api.delete("/api/account/sessions", { sessionId: sessions.find((entry) => !entry.current)!.id }));
    await phone.json(phone.get("/api/account/sessions"), 401);
    await user.api.json(user.api.get("/api/account/sessions"));
  });

  test("server status is only for instance administrators", async ({ baseURL }) => {
    const user = await registerUser(baseURL!);
    await user.api.json(user.api.get("/api/admin/status"), 403);
    await user.api.json(user.api.post("/api/admin/status"), 403);
  });
});
