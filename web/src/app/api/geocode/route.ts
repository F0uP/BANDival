import { NextRequest, NextResponse } from "next/server";
import { requireAuthUser } from "@/lib/auth";
import { errorResponse, HttpError } from "@/lib/http";

export const runtime = "nodejs";

/*
 * Address suggestions for event venues via OpenStreetMap Nominatim – proxied by the server so that
 * (a) the strict CSP stays intact, (b) the browser does not send every keystroke plus its IP to a third party and
 * (c) Nominatim's usage policy (identifying User-Agent, ≤ 1 request/s, caching) is respected.
 */

const cache = new Map<string, { at: number; results: Array<{ label: string }> }>();
const CACHE_MS = 24 * 60 * 60 * 1000;
let lastRequestAt = 0;

export async function GET(request: NextRequest) {
  try {
    await requireAuthUser(request);
    const query = (request.nextUrl.searchParams.get("q") ?? "").trim().slice(0, 200);
    if (query.length < 4) return NextResponse.json({ results: [] });
    if (process.env.GEOCODING === "off") return NextResponse.json({ results: [] });

    const key = query.toLowerCase();
    const hit = cache.get(key);
    if (hit && Date.now() - hit.at < CACHE_MS) return NextResponse.json({ results: hit.results });

    // Global 1 request per second (Nominatim policy).
    const wait = lastRequestAt + 1000 - Date.now();
    if (wait > 0) await new Promise((resolve) => setTimeout(resolve, Math.min(wait, 1000)));
    lastRequestAt = Date.now();

    const url = `https://nominatim.openstreetmap.org/search?format=jsonv2&limit=4&q=${encodeURIComponent(query)}`;
    const response = await fetch(url, {
      headers: { Accept: "application/json", "User-Agent": "Bandival/2 (self-hosted band management; venue suggestions)" },
      signal: AbortSignal.timeout(5000),
    }).catch(() => null);
    if (!response?.ok) throw new HttpError("Adressvorschläge sind gerade nicht verfügbar.", 502);
    const data = (await response.json()) as Array<{ display_name?: string }>;
    const results = data.map((entry) => ({ label: String(entry.display_name ?? "").slice(0, 300) })).filter((entry) => entry.label);
    if (cache.size > 2000) cache.clear();
    cache.set(key, { at: Date.now(), results });
    return NextResponse.json({ results });
  } catch (error) {
    return errorResponse(error);
  }
}
