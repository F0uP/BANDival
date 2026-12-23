import { expect, test } from "@playwright/test";
import { estimateKey, estimateTempo } from "../../src/lib/audio-analysis";
import { semitonesBetween } from "../../src/lib/client/music";
import { meterForMetronome } from "../../src/lib/client/live-metronome";
import { computeTotals, formatInvoiceNumber, numberRestartsYearly } from "../../src/lib/invoice-math";
import { parseIcsBusyBlocks } from "../../src/lib/ics";
import { mergeDocument, sideOptionId, type DocSpec } from "../../src/lib/merge/document";
import { emptyScore, layoutMeasures, normalizeKey, parseMeter, totalTicks, transposeScore, type ScoreDoc, type ScoreEvent } from "../../src/lib/notation/model";
import { scoreToAbc } from "../../src/lib/notation/abc";
import { partFor } from "../../src/lib/client/my-part";
import { normalizeRecoveryCode } from "../../src/lib/totp";
import { isDisguisedUploadPath } from "../../src/lib/upload-path";

/** Pure functions – no server or browser needed. */
test.describe("pure helpers", () => {
  test("song keys", () => {
    const cases: Record<string, string> = {
      "C major": "C", "Cmaj": "C", "A-Moll": "Am", "Am": "Am", "a": "Am", "Es-Dur": "Eb", "As": "Ab", "Fis-Moll": "F#m", "H": "B", "h-Moll": "Bm",
      "Bb major": "Bb", "D#": "Eb", "f#": "F#", "": "C", "???": "C",
    };
    for (const [input, expected] of Object.entries(cases)) expect(normalizeKey(input), input).toBe(expected);
  });

  test("gig key → semitones", () => {
    expect(semitonesBetween("C", "D")).toBe(2);
    expect(semitonesBetween("Am", "Gm")).toBe(-2);
    expect(semitonesBetween("H", "C")).toBe(1);
    expect(semitonesBetween(null, "C")).toBe(0);
  });

  test("compound meters", () => {
    expect(meterForMetronome("6/8")).toMatchObject({ beatsPerBar: 2, subdivision: 3 });
    expect(meterForMetronome("3/4")).toMatchObject({ beatsPerBar: 3, subdivision: 1 });
  });

  test("invoices: exact negative cancellation and continuous numbers", () => {
    const items = [{ description: "x", quantity: 1, unit: "", unitPriceCents: 104_350, vatRate: 19 }];
    const plus = computeTotals(items, false);
    const minus = computeTotals(items.map((item) => ({ ...item, unitPriceCents: -item.unitPriceCents })), false);
    expect(minus.grossCents).toBe(-plus.grossCents);
    expect(numberRestartsYearly("RE-{YYYY}-{NNN}")).toBe(true);
    expect(numberRestartsYearly("{YY}{NNNN}")).toBe(true);
    expect(numberRestartsYearly("RE-{NNN}")).toBe(false);
    expect(formatInvoiceNumber("RE-{NNN}", 2027, 1, 41)).toBe("RE-041");
  });

  test("calendar import: long running series and floating times", () => {
    const ics = ["BEGIN:VCALENDAR", "X-WR-TIMEZONE:Europe/Berlin",
      "BEGIN:VEVENT", "UID:work", "DTSTART;TZID=Europe/Berlin:20200106T090000", "DTEND;TZID=Europe/Berlin:20200106T170000", "RRULE:FREQ=WEEKLY;BYDAY=MO,TU,WE,TH,FR", "END:VEVENT",
      "BEGIN:VEVENT", "UID:float", "DTSTART:20261221T200000", "DTEND:20261221T220000", "SUMMARY:Floating", "END:VEVENT", "END:VCALENDAR"].join("\r\n");
    const blocks = parseIcsBusyBlocks(ics, new Date("2026-12-14T00:00:00Z"), new Date("2027-01-14T00:00:00Z"));
    expect(blocks.filter((block) => block.title !== "Floating").length).toBeGreaterThan(20);
    expect(blocks.find((block) => block.title === "Floating")?.startsAt.toISOString()).toBe("2026-12-21T19:00:00.000Z");
  });

  test("merge: a kept item stays at its position", () => {
    const spec = { items: { kind: "list", label: "Songs", itemFields: { note: { kind: "scalar", label: "Notiz" } }, itemLabel: (item: Record<string, unknown>) => String(item.id) } } as unknown as DocSpec;
    const base = { items: [{ id: "a", note: "" }, { id: "x", note: "" }, { id: "b", note: "" }] };
    const ours = { items: [{ id: "a", note: "" }, { id: "x", note: "geändert" }, { id: "b", note: "" }] };
    const theirs = { items: [{ id: "a", note: "" }, { id: "b", note: "" }] };
    const open = mergeDocument(spec, base, ours, theirs, { theirsName: "Sam" });
    expect(open.conflicts).toHaveLength(1);
    expect(sideOptionId(open.conflicts[0], "ours")).toBe("keep");
    expect(sideOptionId(open.conflicts[0], "theirs")).toBe("delete");
    const kept = mergeDocument(spec, base, ours, theirs, { theirsName: "Sam", choices: { [open.conflicts[0].id]: { option: "keep" } } });
    expect(kept.conflicts).toHaveLength(0);
    expect((kept.merged.items as Array<{ id: string }>).map((item) => item.id)).toEqual(["a", "x", "b"]);
  });

  test("recovery codes work without dash and in upper case", () => {
    expect(normalizeRecoveryCode("ABCDE FGHJK")).toBe("abcde-fghjk");
    expect(normalizeRecoveryCode("abcde-fghjk")).toBe("abcde-fghjk");
    expect(normalizeRecoveryCode("123456")).toBeNull();
  });

  test("encoded upload paths are recognised", () => {
    for (const path of ["/uploads%2Fsongs%2Fx.html", "/%75ploads/a/b", "/uploads%252Fa/b", "/uploads%5Ca%5Cb", "/x/..%2Fuploads/a/b", "/x%2F..%2F..%2Fuploads%2Fa", "/UPLOADS%2Fa", "//uploads%2Fa", "/a/%2e%2e/exports/x"]) {
      expect(isDisguisedUploadPath(path), path).toBe(true);
    }
    for (const path of ["/app/songs/uploads", "/b/uploads", "/uploads", "/app/songs?x=%2Fuploads", "/login", "/b/caf%C3%A9", "/b/100%25"]) {
      expect(isDisguisedUploadPath(path), path).toBe(false);
    }
  });

  test("the part for my instrument", () => {
    const parts = [{ instrument: "E-Bass" }, { instrument: "Schlagzeug" }, { instrument: "Keys" }];
    expect(partFor(parts, "Bass")?.instrument).toBe("E-Bass");
    expect(partFor(parts, "Drums")?.instrument).toBe("Schlagzeug");
    expect(partFor(parts, "Klavier")?.instrument).toBe("Keys");
    expect(partFor(parts, "Gesang")).toBeNull();
    expect(partFor(parts, null)).toBeNull();
  });

  test("incomplete and bar-crossing triplets keep the bar grid", () => {
    const note = (duration: ScoreEvent["duration"], triplet = false): ScoreEvent => ({ id: `${Math.random()}`, pitches: [{ step: "C", alter: 0, octave: 4 }], duration, dots: 0, triplet: triplet || undefined });
    const score = (events: ScoreEvent[]): ScoreDoc => ({ ...emptyScore("piano", { meter: "4/4" }), events });
    const cases = {
      "one eighth of a triplet, then whole notes": [note(8, true), note(1), note(1), note(1)],
      "two of three, then quarters": [note(4, true), note(4, true), ...Array.from({ length: 9 }, () => note(4))],
      "triplet across the barline": [note(2), note(4), note(8), note(4, true), note(4, true), note(4, true), note(1), note(2)],
      "complete triplets": [note(8, true), note(8, true), note(8, true), note(4), note(2), note(1)],
    };
    for (const [name, events] of Object.entries(cases)) {
      const doc = score(events);
      const measures = layoutMeasures(doc);
      const { measureTicks } = parseMeter(doc.meter);
      measures.forEach((measure, index) => {
        const ticks = measure.pieces.reduce((sum, piece) => sum + piece.ticks, 0);
        expect(measure.startTick, `${name}: start of bar ${index + 1}`).toBe(index * measureTicks);
        if (index < measures.length - 1) expect(ticks, `${name}: bar ${index + 1}`).toBe(measureTicks);
      });
      expect(measures.flatMap((measure) => measure.pieces).reduce((sum, piece) => sum + piece.ticks, 0), name).toBe(totalTicks(doc));
    }
    // An incomplete group names its size, so the following normal notes stay normal.
    expect(scoreToAbc(score([note(8, true), note(4)])).abc).toContain("(3:2:1");
    expect(scoreToAbc(score(cases["complete triplets"])).abc).toMatch(/\(3[^:]/);
  });

  test("transposing to F# major and D# minor uses the names of the key", () => {
    const doc = (key: string, step: "E" | "B" | "D"): ScoreDoc => ({ ...emptyScore("piano", { key }), events: [{ id: "a", pitches: [{ step, alter: 0, octave: 4 }], duration: 4, dots: 0 }] });
    const chord = (value: string) => value;
    expect(transposeScore(doc("F", "E"), 1, chord)).toMatchObject({ key: "F#", events: [{ pitches: [{ step: "E", alter: 1, octave: 4 }] }] });
    expect(transposeScore(doc("Dm", "E"), 1, chord)).toMatchObject({ key: "D#m", events: [{ pitches: [{ step: "E", alter: 1, octave: 4 }] }] });
    expect(transposeScore(doc("C", "B"), 1, chord)).toMatchObject({ key: "Db", events: [{ pitches: [{ step: "C", alter: 0, octave: 5 }] }] });
  });
});

test("tempo and key estimation lets other requests through while it calculates", async () => {
  // 90 s: decaying kick at 128 BPM (one hit per beat) over an A minor chord
  const rate = 11_025;
  const samples = new Float32Array(rate * 90).map((_, index) => {
    const time = index / rate;
    const chord = [220, 261.63, 329.63].reduce((sum, frequency) => sum + 0.12 * Math.sin(2 * Math.PI * frequency * time), 0);
    return chord + 0.8 * Math.sin(2 * Math.PI * 55 * time) * Math.exp(-30 * (time % (60 / 128)));
  });
  let turns = 0;
  let running = true;
  const others = () => { turns += 1; if (running) setImmediate(others); };
  setImmediate(others);
  const [tempo, key] = [await estimateTempo(samples), await estimateKey(samples)];
  running = false;
  expect(Math.abs((tempo?.bpm ?? 0) - 128)).toBeLessThan(1);
  expect(key?.key).toBe("Am");
  // In one piece this would stop the server (and the live sync on stage) for seconds.
  expect(turns).toBeGreaterThan(10);
});
