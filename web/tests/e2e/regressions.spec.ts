import { writeFileSync } from "node:fs";
import { expect, test } from "@playwright/test";
import { PDFDocument } from "pdf-lib";
import { ApiClient, dateKeyInDays, registerUser, uniqueEmail } from "./helpers";

/** Regression tests for the bugs fixed in the December 2026 audit. */

type SetlistResponse = { setlist: { id: string; revision: number; items: Array<{ id: string; transitionNotes: string | null; song: { id: string } }> } };

async function createSong(user: Awaited<ReturnType<typeof registerUser>>, title: string, extra: Record<string, unknown> = {}) {
  return (await user.api.json<{ song: { id: string } }>(user.api.post("/api/songs", { bandId: user.bandId, title, ...extra }), 201)).song.id;
}

async function createSetlist(user: Awaited<ReturnType<typeof registerUser>>, name: string, songIds: string[]) {
  const created = await user.api.json<{ setlist: { id: string } }>(user.api.post("/api/setlists", { bandId: user.bandId, name }), 201);
  await user.api.json(user.api.patch(`/api/setlists/${created.setlist.id}`, { songIds }));
  return (await user.api.json<SetlistResponse>(user.api.get(`/api/setlists/${created.setlist.id}`))).setlist;
}

test.describe("access", () => {
  test("re-issuing a guest invite keeps the guest role and its setlists", async ({ baseURL }) => {
    const owner = await registerUser(baseURL!, { bandName: "Invite Band" });
    const setlist = await createSetlist(owner, "Gig Samstag", [await createSong(owner, "Opener")]);
    const email = uniqueEmail("sub");
    const invite = await owner.api.json<{ invite: { id: string } }>(owner.api.post(`/api/bands/${owner.bandId}/invites`, { email, role: "guest", guestSetlistIds: [setlist.id] }), 201);
    const copy = await owner.api.json<{ inviteToken: string; emailSent: boolean }>(owner.api.post(`/api/bands/${owner.bandId}/invites/${invite.invite.id}?send=0`));
    expect(copy.emailSent).toBe(false);

    const guest = await registerUser(baseURL!, { email, inviteToken: copy.inviteToken });
    expect(guest.bands.find((band) => band.id === owner.bandId)?.role).toBe("guest");
    await guest.api.json(guest.api.get(`/api/setlists/${setlist.id}`));
    await guest.api.json(guest.api.get(`/api/songs?bandId=${owner.bandId}`), 403);
  });

  test("an invitation for another address is rejected instead of silently ignored", async ({ baseURL }) => {
    const owner = await registerUser(baseURL!);
    const invite = await owner.api.json<{ inviteToken: string }>(owner.api.post(`/api/bands/${owner.bandId}/invites`, { email: uniqueEmail("right") }), 201);
    const api = await ApiClient.create(baseURL!);
    await api.json(api.post("/api/auth/register", { email: uniqueEmail("wrong"), password: "e2e-password-123", displayName: "X", bandName: null, inviteToken: invite.inviteToken }), 400);
  });

  test("uploads are never served without login – also not with encoded slashes", async ({ baseURL }) => {
    const user = await registerUser(baseURL!);
    const songId = await createSong(user, "Files");
    const { attachment } = await user.api.json<{ attachment: { fileUrl: string } }>(
      user.api.upload(`/api/songs/${songId}/attachments`, { file: { name: "text.txt", mimeType: "text/plain", buffer: Buffer.from("geheim") } }), 201);
    expect(await (await user.api.get(attachment.fileUrl)).text()).toBe("geheim");
    const anonymous = await ApiClient.create(baseURL!);
    expect((await anonymous.get(attachment.fileUrl)).status()).toBe(401);
    expect((await anonymous.get(attachment.fileUrl.replace("/uploads/", "/uploads%2F"))).status()).toBe(404);
    expect((await user.api.get(attachment.fileUrl.replace("/uploads/", "/%75ploads%2F"))).status()).toBe(404);
    // Active content is refused, and images must really be images.
    await user.api.json(user.api.upload(`/api/songs/${songId}/attachments`, { file: { name: "evil.html", mimeType: "text/html", buffer: Buffer.from("<script>1</script>") } }), 415);
    await user.api.json(user.api.upload("/api/account/avatar", { file: { name: "evil.html", mimeType: "image/png", buffer: Buffer.from("<script>1</script>") } }), 415);
  });

  test("only owners and admins publish songs on the band page", async ({ baseURL }) => {
    const owner = await registerUser(baseURL!);
    const email = uniqueEmail("member");
    const invite = await owner.api.json<{ inviteToken: string }>(owner.api.post(`/api/bands/${owner.bandId}/invites`, { email }), 201);
    const member = await registerUser(baseURL!, { email, inviteToken: invite.inviteToken });
    const songId = await createSong(owner, "Single");
    await member.api.json(member.api.patch(`/api/songs/${songId}`, { isPublic: true }), 403);
    await member.api.json(member.api.patch(`/api/songs/${songId}`, { tempoBpm: 120 }));
    await owner.api.json(owner.api.patch(`/api/songs/${songId}`, { isPublic: true }));
  });

  test("deleting an account keeps shared tasks of the band", async ({ baseURL }) => {
    const owner = await registerUser(baseURL!);
    const email = uniqueEmail("leaver");
    const invite = await owner.api.json<{ inviteToken: string }>(owner.api.post(`/api/bands/${owner.bandId}/invites`, { email }), 201);
    const member = await registerUser(baseURL!, { email, inviteToken: invite.inviteToken });
    const songId = await createSong(owner, "Task song");
    await member.api.json(member.api.post("/api/boards/tasks", { bandId: owner.bandId, songId, title: "Bridge üben" }), 201);
    await member.api.json(member.api.delete("/api/account/delete", { password: "e2e-password-123" }));
    const { tasks } = await owner.api.json<{ tasks: Array<{ title: string }> }>(owner.api.get(`/api/boards/tasks?bandId=${owner.bandId}&songId=${songId}`));
    expect(tasks.map((task) => task.title)).toEqual(["Bridge üben"]);
  });
});

test.describe("backup & restore", () => {
  test("restore keeps notation, parts and guest access and refuses rows of other bands", async ({ baseURL }) => {
    const owner = await registerUser(baseURL!, { bandName: "Backup Band" });
    const victim = await registerUser(baseURL!, { bandName: "Victim Band" });
    const victimSong = await createSong(victim, "Fremder Song");
    const songId = await createSong(owner, "Mit Noten");
    const setlist = await createSetlist(owner, "Set", [songId]);
    const { score } = await owner.api.json<{ score: { id: string } }>(owner.api.post(`/api/songs/${songId}/scores`, { title: "Lead", data: { version: 1, instrument: "piano", key: "C", meter: "4/4", tempo: 100, events: [] } }), 201);
    const email = uniqueEmail("guest");
    const invite = await owner.api.json<{ inviteToken: string }>(owner.api.post(`/api/bands/${owner.bandId}/invites`, { email, role: "guest", guestSetlistIds: [setlist.id] }), 201);
    const guest = await registerUser(baseURL!, { email, inviteToken: invite.inviteToken });

    const backup = await owner.api.json<{ version: number; data: Record<string, unknown[]> }>(owner.api.get(`/api/bands/${owner.bandId}/backup`));
    expect(backup.version).toBe(4);
    // A manipulated file must not write into another band.
    backup.data.lyricsRevisions.push({ id: "22222222-2222-4222-8222-222222222222", songId: victimSong, revisionNumber: 99, title: "x", lyricsMarkdown: "gekapert", isCurrent: true });
    backup.data.audioVersions.push({ id: "33333333-3333-4333-8333-333333333333", songId, versionNumber: 9, fileUrl: `/uploads/audio/${victimSong}/x.mp3`, fileName: "x.mp3", mimeType: "audio/mpeg", isCurrent: true });
    const result = await owner.api.json<{ skipped: Record<string, number> }>(owner.api.post(`/api/bands/${owner.bandId}/backup`, backup));
    expect(result.skipped).toMatchObject({ lyricsRevisions: 1, audioVersions: 1 });
    const foreign = await victim.api.json<{ song: { lyricsRevisions: unknown[] } }>(victim.api.get(`/api/songs/${victimSong}`));
    expect(foreign.song.lyricsRevisions).toHaveLength(0);

    await owner.api.json(owner.api.get(`/api/songs/${songId}/scores/${score.id}`));
    await guest.api.json(guest.api.get(`/api/setlists/${setlist.id}`));

    // Older backups without these tables keep the current data instead of deleting it.
    for (const key of ["scores", "guestAccess", "parts"]) delete backup.data[key];
    const old = await owner.api.json<{ keptFromCurrent: string[] }>(owner.api.post(`/api/bands/${owner.bandId}/backup`, { version: 2, data: backup.data }));
    expect(old.keptFromCurrent).toEqual(expect.arrayContaining(["scores", "guestAccess"]));
    await owner.api.json(owner.api.get(`/api/songs/${songId}/scores/${score.id}`));
    await guest.api.json(guest.api.get(`/api/setlists/${setlist.id}`));
  });
});

test.describe("setlists & events", () => {
  test("setlist entries keep their ids when the setlist is saved", async ({ baseURL }) => {
    const user = await registerUser(baseURL!);
    const [a, b, c] = [await createSong(user, "A"), await createSong(user, "B"), await createSong(user, "C")];
    const before = await createSetlist(user, "Set", [a, b, c]);
    const idOf = (setlist: typeof before, songId: string) => setlist.items.find((item) => item.song.id === songId)!.id;
    // Two notes in a row (AI suggestion, offline outbox) – the second one used to fail with 404.
    await user.api.json(user.api.patch(`/api/setlists/${before.id}/items/${idOf(before, a)}`, { transitionNotes: "direkt rein" }));
    await user.api.json(user.api.patch(`/api/setlists/${before.id}/items/${idOf(before, b)}`, { transitionNotes: "Ansage" }));
    await user.api.json(user.api.patch(`/api/setlists/${before.id}`, { songIds: [c, b, a] }));
    const after = (await user.api.json<SetlistResponse>(user.api.get(`/api/setlists/${before.id}`))).setlist;
    expect(after.items.map((item) => item.song.id)).toEqual([c, b, a]);
    for (const song of [a, b, c]) expect(idOf(after, song)).toBe(idOf(before, song));
    expect(after.items.map((item) => item.transitionNotes)).toEqual([null, "Ansage", "direkt rein"]);
  });

  test("editing a series keeps single cancellations and setlists", async ({ baseURL }) => {
    const user = await registerUser(baseURL!);
    const setlist = await createSetlist(user, "Probenplan", []);
    const created = await user.api.json<{ events: Array<{ id: string }> }>(user.api.post("/api/events", {
      bandId: user.bandId, title: "Probe", kind: "rehearsal", startsAt: `${dateKeyInDays(3)}T18:00:00.000Z`, recurrenceEveryDays: 7, recurrenceCount: 3,
    }), 201);
    const [first, second, third] = created.events.map((event) => event.id);
    await user.api.json(user.api.patch(`/api/events/${second}`, { status: "cancelled", scope: "single" }));
    await user.api.json(user.api.patch(`/api/events/${third}`, { setlistId: setlist.id, scope: "single" }));
    await user.api.json(user.api.patch(`/api/events/${first}`, { title: "Probe", venueLabel: "Neuer Raum", status: "planned", setlistId: null, scope: "series" }));
    type EventResponse = { event: { status: string; setlistId: string | null; venueLabel: string | null } };
    const two = (await user.api.json<EventResponse>(user.api.get(`/api/events/${second}`))).event;
    const three = (await user.api.json<EventResponse>(user.api.get(`/api/events/${third}`))).event;
    expect(two).toMatchObject({ status: "cancelled", venueLabel: "Neuer Raum" });
    expect(three).toMatchObject({ setlistId: setlist.id, venueLabel: "Neuer Raum" });
  });

  test("announcements keep the click leader", async ({ baseURL }) => {
    const user = await registerUser(baseURL!);
    const setlist = await createSetlist(user, "Live", [await createSong(user, "A"), await createSong(user, "B")]);
    const post = (body: Record<string, unknown>) => user.api.json(user.api.post(`/api/live/${setlist.id}`, { index: 0, songId: null, ...body }));
    await post({ metronome: { running: true, bpm: 120, beatsPerBar: 4, beatUnit: 4, countInBars: 1, gridStartEpochMs: Date.now() }, deviceId: "leader-device" });
    await post({ message: "Zugabe!", deviceId: "other-device" });
    const controller = new AbortController();
    const cookies = (await user.api.ctx.storageState()).cookies.map((cookie) => `${cookie.name}=${cookie.value}`).join("; ");
    const stream = await fetch(`${baseURL}/api/live/${setlist.id}?device=watcher-device`, { headers: { cookie: cookies }, signal: controller.signal });
    const chunk = new TextDecoder().decode((await stream.body!.getReader().read()).value);
    controller.abort();
    expect(chunk).toContain("event: hello");
    const state = (JSON.parse(chunk.split("data: ")[1].split("\n")[0]) as { state: { leaderDevice: string; message: string; metronome: { running: boolean } } }).state;
    expect(state).toMatchObject({ leaderDevice: "leader-device", message: "Zugabe!", metronome: { running: true } });
  });
});

test.describe("invoices", () => {
  test("long texts stay inside the PDF and continue on the next page", async ({ baseURL }) => {
    const { api, bandId } = await registerUser(baseURL!);
    await api.json(api.put(`/api/bands/${bandId}/invoice-settings`, {
      issuerName: "Die außergewöhnlich lange Bandbezeichnung mit Bläsersektion GbR", issuerContact: "Alexandra Mustermann-Beispielhausen",
      street: "Lange Straße 123, Hinterhaus, Aufgang C, 4. Stock links", zip: "12345", city: "Beispielstadt am Fluss", country: "Deutschland",
      email: "rechnungen-und-buchhaltung@eine-sehr-lange-domain-fuer-bands.example", website: "https://eine-sehr-lange-domain-fuer-bands.example/kontakt/rechnungen",
      taxNumber: "12/345/67890", iban: "DE02120300000000202051", bankName: "Testbank Musterstadt und Umgebung eG", accountHolder: "Alexandra Mustermann-Beispielhausen",
    }));
    const { invoice } = await api.json<{ invoice: { id: string } }>(api.post(`/api/bands/${bandId}/invoices`, {
      recipient: { company: "Veranstaltungsgesellschaft für außergewöhnliche Konzertereignisse mbH & Co. KG", name: "Kim Beispiel", street: "Weg 1", zip: "10115", city: "Berlin" },
      items: [{ description: `Auftritt ${"x".repeat(120)}`, quantity: 1, unit: "Pauschal", unitPriceCents: 100_000, vatRate: 0 }], serviceDate: dateKeyInDays(5),
    }), 201);
    const pages = async () => {
      const response = await api.get(`/api/invoices/${invoice.id}/pdf`);
      expect(response.ok()).toBe(true);
      const bytes = await response.body();
      if (process.env.INVOICE_PDF) writeFileSync(process.env.INVOICE_PDF, bytes);
      return (await PDFDocument.load(bytes)).getPageCount();
    };
    expect(await pages()).toBe(1);
    await api.json(api.patch(`/api/invoices/${invoice.id}`, { notes: Array.from({ length: 35 }, (_, index) => `Hinweis ${index + 1}: Anfahrt und Technik wie besprochen.`).join("\n") }));
    expect(await pages()).toBe(2);
  });

  test("a corrected invoice after a cancellation is booked again", async ({ baseURL }) => {
    const { api, bandId } = await registerUser(baseURL!);
    await api.json(api.put(`/api/bands/${bandId}/invoice-settings`, {
      issuerName: "Band GbR", street: "Weg 1", zip: "20095", city: "Hamburg", taxNumber: "12/345/67890", numberFormat: "RE-{NNN}", smallBusiness: true,
    }));
    const { events: [gig] } = await api.json<{ events: Array<{ id: string }> }>(api.post("/api/events", { bandId, title: "Clubshow", kind: "gig", startsAt: `${dateKeyInDays(5)}T19:00:00.000Z` }), 201);
    const recipient = { name: "Club", street: "Str. 2", zip: "20095", city: "Hamburg" };
    const items = [{ description: "Auftritt", quantity: 1, unit: "Pauschal", unitPriceCents: 100_000, vatRate: 0 }];
    type InvoiceResponse = { invoice: { id: string; number: string | null; status: string; grossCents: number } };
    const issue = async () => {
      const draft = await api.json<InvoiceResponse>(api.post(`/api/bands/${bandId}/invoices`, { eventId: gig.id, recipient, items, serviceDate: dateKeyInDays(5) }), 201);
      return (await api.json<InvoiceResponse>(api.post(`/api/invoices/${draft.invoice.id}/issue`))).invoice;
    };
    const income = async () => (await api.json<{ transactions: Array<{ amountCents: number }> }>(api.get(`/api/bands/${bandId}/finance`))).transactions.reduce((sum, entry) => sum + entry.amountCents, 0);

    const first = await issue();
    await api.json(api.post(`/api/invoices/${first.id}/pay`));
    expect(await income()).toBe(100_000);
    const cancellation = (await api.json<InvoiceResponse>(api.post(`/api/invoices/${first.id}/cancel`))).invoice;
    expect(cancellation.grossCents).toBe(-100_000);
    expect(await income()).toBe(0);
    await api.json(api.post(`/api/invoices/${first.id}/cancel`), 409);
    const second = await issue();
    expect([first.number, cancellation.number, second.number]).toEqual(["RE-001", "RE-002", "RE-003"]);
    await api.json(api.post(`/api/invoices/${second.id}/pay`));
    expect(await income()).toBe(100_000);
  });
});
