import { expect, test } from "@playwright/test";
import { device, registerUser, uniqueEmail } from "./helpers";

/** Stage mode in real browsers: offline use, recovery after a reload and live sync between two devices. */

type User = Awaited<ReturnType<typeof registerUser>>;

async function clubset(user: User): Promise<string> {
  const songs: string[] = [];
  for (const [title, key] of [["Midnight Run", "Am"], ["Paper Planes", "C"], ["Static Hearts", "Em"]]) {
    const { song } = await user.api.json<{ song: { id: string } }>(user.api.post("/api/songs", { bandId: user.bandId, title, keySignature: key, tempoBpm: 120, chordProText: `[Am]Text\n${title} im Refrain` }), 201);
    songs.push(song.id);
  }
  const { setlist } = await user.api.json<{ setlist: { id: string } }>(user.api.post("/api/setlists", { bandId: user.bandId, name: "Clubset" }), 201);
  await user.api.json(user.api.patch(`/api/setlists/${setlist.id}`, { songIds: songs }));
  return setlist.id;
}

test("the stage mode works offline and continues at the same song after a reload", async ({ browser, baseURL }) => {
  const user = await registerUser(baseURL!);
  const setlistId = await clubset(user);
  const context = await device(browser, baseURL!, user.email);
  const page = await context.newPage();
  await page.goto(`/app/setlists/${setlistId}/stage`);
  await expect(page.getByRole("heading", { name: "Midnight Run" })).toBeVisible();
  // Stored completely (songs, parts, notation AND the pages themselves).
  await expect.poll(() => page.evaluate((id) => Boolean(JSON.parse(localStorage.getItem("bandival.offline.v1") ?? "{}")[id]), setlistId), { timeout: 45_000 }).toBe(true);

  await context.setOffline(true);
  await page.keyboard.press("PageDown");
  await expect(page.getByRole("heading", { level: 1, name: "Paper Planes" })).toBeVisible();
  await page.reload();
  await expect(page.getByRole("heading", { level: 1, name: "Paper Planes" })).toBeVisible();
  await expect(page.getByText("Paper Planes im Refrain")).toBeVisible();
  await expect(page.getByRole("button", { name: "Vorheriger Song" })).toBeEnabled();
  // Songs that were never opened are available, too.
  await page.keyboard.press("PageDown");
  await expect(page.getByText("Static Hearts im Refrain")).toBeVisible();
  await context.close();
});

test("followers change songs without a click, and a leaving leader stops the click for everybody", async ({ browser, baseURL }) => {
  const owner = await registerUser(baseURL!, { name: "Lena Leader", bandName: "Live Band" });
  const email = uniqueEmail("follower");
  const invite = await owner.api.json<{ inviteToken: string }>(owner.api.post(`/api/bands/${owner.bandId}/invites`, { email }), 201);
  await registerUser(baseURL!, { name: "Finn Follower", email, inviteToken: invite.inviteToken });
  const setlistId = await clubset(owner);
  const [leaderDevice, followerDevice] = await Promise.all([device(browser, baseURL!, owner.email), device(browser, baseURL!, email)]);
  const [leader, follower] = await Promise.all([leaderDevice.newPage(), followerDevice.newPage()]);
  await Promise.all([leader, follower].map(async (page) => {
    await page.goto(`/app/setlists/${setlistId}/stage`);
    await expect(page.getByRole("heading", { level: 1, name: "Midnight Run" })).toBeVisible();
  }));

  await leader.keyboard.press("PageDown");
  await expect(follower.getByRole("heading", { level: 1, name: "Paper Planes" })).toBeVisible();
  // The follower may look ahead without pulling the band along.
  await follower.keyboard.press("PageDown");
  await expect(follower.getByRole("heading", { level: 1, name: "Static Hearts" })).toBeVisible();
  await expect(leader.getByRole("heading", { level: 1, name: "Paper Planes" })).toBeVisible();

  await leader.getByRole("button", { name: "Metronom starten (M)" }).click();
  await expect(follower.getByText(/Folgt Lena Leader/)).toBeVisible();
  await expect(follower.getByRole("heading", { level: 1, name: "Paper Planes" })).toBeVisible();
  // Changing the song stops the click (no auto start) – the next song change still reaches everybody.
  await leader.keyboard.press("PageDown");
  await expect(follower.getByRole("heading", { level: 1, name: "Static Hearts" })).toBeVisible();
  await expect(follower.getByText(/Folgt Lena Leader/)).toBeHidden();
  await leader.keyboard.press("PageUp");
  await expect(follower.getByRole("heading", { level: 1, name: "Paper Planes" })).toBeVisible();

  await leader.getByRole("button", { name: "Metronom starten (M)" }).click();
  await expect(follower.getByText(/Folgt Lena Leader/)).toBeVisible();
  await leader.goto("/app");
  await expect(follower.getByText(/Folgt Lena Leader/)).toBeHidden({ timeout: 8_000 });
  await Promise.all([leaderDevice.close(), followerDevice.close()]);
});

test("a part being typed survives a reload and is gone after discarding it", async ({ browser, baseURL }) => {
  const user = await registerUser(baseURL!);
  const { song } = await user.api.json<{ song: { id: string } }>(user.api.post("/api/songs", { bandId: user.bandId, title: "Midnight Run", chordProText: "[Am]Text" }), 201);
  const context = await device(browser, baseURL!, user.email);
  const page = await context.newPage();
  const openEditor = async () => {
    await page.goto(`/app/songs/${song.id}`);
    await page.getByRole("button", { name: "Stimme", exact: true }).click();
  };
  const content = page.getByRole("textbox", { name: "Inhalt" });
  await openEditor();
  await page.getByLabel("Instrument").fill("Bass");
  await content.fill("E|-0-0-3-|");
  await expect.poll(() => page.evaluate((id) => localStorage.getItem(`bandival.draft.part:${id}:new`), song.id)).toContain("E|-0-0-3-|");
  await openEditor();
  await expect(content).toHaveValue("E|-0-0-3-|");
  await expect(page.getByLabel("Instrument")).toHaveValue("Bass");
  await page.getByRole("button", { name: "Entwurf verwerfen" }).click();
  await expect(content).toHaveValue("");
  await context.close();
});
