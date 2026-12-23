/** Pure invoice arithmetic and numbering (no database or server imports – unit-tested in tests/e2e/units.spec.ts). */
import type { InvoiceItem } from "@/lib/invoice";

export function computeTotals(items: InvoiceItem[], smallBusiness: boolean, reverseCharge = false) {
  // Half away from zero (Math.round rounds -0.5 up): a cancellation invoice must be the exact negative.
  const round = (value: number) => Math.sign(value) * Math.round(Math.abs(value));
  const lines = items.map((item) => round(item.quantity * item.unitPriceCents));
  const netCents = lines.reduce((sum, value) => sum + value, 0);
  const byRate = new Map<number, number>();
  if (!smallBusiness && !reverseCharge) {
    items.forEach((item, index) => byRate.set(item.vatRate, (byRate.get(item.vatRate) ?? 0) + lines[index]));
  }
  // Net amounts per tax rate (§ 14 Abs. 4 Nr. 7 UStG) – zero-rated lines are listed as well.
  const vatGroups = Array.from(byRate, ([rate, base]) => ({ rate, baseCents: base, vatCents: round((base * rate) / 100) }))
    .filter((group) => group.baseCents !== 0)
    .sort((a, b) => b.rate - a.rate);
  const vatCents = vatGroups.reduce((sum, group) => sum + group.vatCents, 0);
  return { lines, netCents, vatGroups, vatCents, grossCents: netCents + vatCents };
}

/** Formats the invoice number from the pattern ({YYYY}, {YY}, {MM}, {N…} = zero-padded sequence). */
/** With {YYYY}/{YY} in the format the sequence restarts every year – otherwise it runs on continuously. */
export function numberRestartsYearly(pattern: string): boolean {
  return /\{YY(YY)?\}/.test(pattern || "RE-{YYYY}-{NNN}");
}

export function formatInvoiceNumber(pattern: string, year: number, month: number, sequence: number): string {
  return (pattern || "RE-{YYYY}-{NNN}")
    .replace(/\{YYYY\}/g, String(year))
    .replace(/\{YY\}/g, String(year).slice(-2))
    .replace(/\{MM\}/g, String(month).padStart(2, "0"))
    .replace(/\{(N+)\}/g, (_, digits: string) => String(sequence).padStart(digits.length, "0"));
}
