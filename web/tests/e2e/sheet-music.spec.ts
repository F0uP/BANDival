import { crc32 } from "node:zlib";
import { expect, test } from "@playwright/test";
import { device, registerUser } from "./helpers";

const SCORE = `<?xml version="1.0" encoding="UTF-8"?>
<score-partwise version="4.0">
  <work><work-title>Midnight Run</work-title></work>
  <part-list><score-part id="P1"><part-name>Gesang</part-name></score-part></part-list>
  <part id="P1"><measure number="1">
    <attributes><divisions>1</divisions><key><fifths>0</fifths></key><time><beats>4</beats><beat-type>4</beat-type></time><clef><sign>G</sign><line>2</line></clef></attributes>
    ${["C", "D", "E", "F"].map((step) => `<note><pitch><step>${step}</step><octave>4</octave></pitch><duration>1</duration><type>quarter</type></note>`).join("")}
  </measure></part>
</score-partwise>`;

const CONTAINER = `<?xml version="1.0" encoding="UTF-8"?><container><rootfiles><rootfile full-path="score.musicxml" media-type="application/vnd.recordare.musicxml+xml"/></rootfiles></container>`;

/** Minimal ZIP archive without compression – that is what an .mxl file is. */
function zip(files: Record<string, string>): Buffer {
  const local: Buffer[] = [];
  const central: Buffer[] = [];
  let offset = 0;
  for (const [name, text] of Object.entries(files)) {
    const [path, data] = [Buffer.from(name), Buffer.from(text)];
    const meta = Buffer.alloc(26);
    meta.writeUInt16LE(20, 0);
    meta.writeUInt32LE(crc32(data), 10);
    meta.writeUInt32LE(data.length, 14);
    meta.writeUInt32LE(data.length, 18);
    meta.writeUInt16LE(path.length, 22);
    const entry = Buffer.concat([Buffer.from("PK\x03\x04"), meta, path, data]);
    const tail = Buffer.alloc(14);
    tail.writeUInt32LE(offset, 10);
    central.push(Buffer.concat([Buffer.from("PK\x01\x02"), Buffer.from([20, 0]), meta, tail, path]));
    local.push(entry);
    offset += entry.length;
  }
  const directory = Buffer.concat(central);
  const end = Buffer.alloc(18);
  end.writeUInt16LE(central.length, 4);
  end.writeUInt16LE(central.length, 6);
  end.writeUInt32LE(directory.length, 8);
  end.writeUInt32LE(offset, 12);
  return Buffer.concat([...local, directory, Buffer.from("PK\x05\x06"), end]);
}

test("MusicXML files are drawn as sheet music, broken ones are explained", async ({ browser, baseURL }) => {
  const user = await registerUser(baseURL!, { name: "Nora Noten", bandName: "Notenband" });
  const { song } = await user.api.json<{ song: { id: string } }>(user.api.post("/api/songs", { bandId: user.bandId, title: "Midnight Run" }), 201);
  const files: Array<[string, Buffer]> = [
    ["plain.musicxml", Buffer.from(SCORE)],
    ["packed.mxl", zip({ "META-INF/container.xml": CONTAINER, "score.musicxml": SCORE })],
    ["broken.musicxml", Buffer.from("<score-partwise><part>")],
  ];
  for (const [name, buffer] of files) {
    await user.api.json(user.api.upload(`/api/songs/${song.id}/attachments`, { file: { name, mimeType: "application/octet-stream", buffer } }), 201);
  }

  const context = await device(browser, baseURL!, user.email);
  const page = await context.newPage();
  await page.goto(`/app/songs/${song.id}?tab=files`);
  const row = (name: string) => page.getByRole("listitem").filter({ hasText: name });
  const notes = page.locator(".sheet-music .vf-stavenote");
  for (const name of ["plain.musicxml", "packed.mxl"]) {
    await row(name).getByRole("button", { name: "Anzeigen" }).click();
    // The first score loads the notation library (about 1.5 MB).
    await expect(notes).toHaveCount(4, { timeout: 30_000 });
    await expect(page.getByText("Noten werden geladen …")).toHaveCount(0);
    await expect(page.locator(".sheet-music")).toContainText("Midnight Run");
    await row(name).getByRole("button", { name: "Ausblenden" }).click();
    await expect(page.locator(".sheet-music")).toHaveCount(0);
  }

  // Switching directly from one file to the next leaves nothing of the old one behind.
  await row("plain.musicxml").getByRole("button", { name: "Anzeigen" }).click();
  await expect(notes).toHaveCount(4);
  await row("packed.mxl").getByRole("button", { name: "Anzeigen" }).click();
  await expect(page.locator(".sheet-music svg")).toHaveCount(1);
  await expect(notes).toHaveCount(4);
  await row("broken.musicxml").getByRole("button", { name: "Anzeigen" }).click();
  await expect(page.getByText("Die Noten konnten nicht dargestellt werden", { exact: false })).toBeVisible();
  await expect(notes).toHaveCount(0);
  await context.close();
});
