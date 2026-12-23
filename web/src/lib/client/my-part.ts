const clean = (value: string | null | undefined) => (value ?? "").toLowerCase().replace(/[^a-zäöüß0-9]/g, "");

/** Different words for the same instrument ("Schlagzeug" ↔ "Drums", "Vocals" ↔ "Gesang" …). */
const SAME = [
  ["drum", "schlagzeug", "percussion"],
  ["gesang", "vocal", "voice", "stimme", "sänger"],
  ["git", "guitar"],
  ["bass"],
  ["key", "piano", "klavier", "orgel", "synth"],
  ["sax"], ["trompete", "trumpet"], ["posaune", "trombone"], ["geige", "violin"],
];

/** The part that fits an instrument: exact name first, then partial matches ("Bass" ↔ "E-Bass"), then synonyms. */
export function partFor<T extends { instrument: string }>(parts: T[], instrument: string | null | undefined): T | null {
  const mine = clean(instrument);
  if (!mine) return null;
  const exact = parts.find((part) => clean(part.instrument) === mine);
  if (exact) return exact;
  const partial = parts.find((part) => clean(part.instrument).includes(mine) || (clean(part.instrument).length > 2 && mine.includes(clean(part.instrument))));
  if (partial) return partial;
  const group = SAME.find((words) => words.some((word) => mine.includes(word)));
  return (group && parts.find((part) => group.some((word) => clean(part.instrument).includes(word)))) || null;
}
