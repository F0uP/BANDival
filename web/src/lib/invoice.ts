import { readFile } from "node:fs/promises";
import { PDFDocument, StandardFonts, rgb, type PDFFont, type PDFImage, type PDFPage } from "pdf-lib";
import QRCode from "qrcode";
import { z } from "zod";
import { toWinAnsi, toWinAnsiLines } from "@/lib/setlist-pdf";
import { computeTotals, formatInvoiceNumber, numberRestartsYearly } from "@/lib/invoice-math";
import { resolveUploadPath } from "@/lib/storage";

/* ---------------- Settings (issuer data of the band) ---------------- */

export const invoiceSettingsSchema = z.object({
  issuerName: z.string().trim().max(120).default(""),
  issuerContact: z.string().trim().max(120).default(""),
  street: z.string().trim().max(120).default(""),
  zip: z.string().trim().max(16).default(""),
  city: z.string().trim().max(80).default(""),
  country: z.string().trim().max(60).default("Deutschland"),
  email: z.string().trim().max(200).default(""),
  phone: z.string().trim().max(60).default(""),
  website: z.string().trim().max(200).default(""),
  taxNumber: z.string().trim().max(40).default(""),
  vatId: z.string().trim().max(20).default(""),
  /** Kleinunternehmerregelung (§ 19 UStG): no VAT is charged. */
  smallBusiness: z.boolean().default(true),
  defaultVatRate: z.number().min(0).max(30).default(19),
  accountHolder: z.string().trim().max(120).default(""),
  iban: z.string().trim().max(40).default(""),
  bic: z.string().trim().max(16).default(""),
  bankName: z.string().trim().max(80).default(""),
  paymentTermDays: z.number().int().min(0).max(120).default(14),
  numberFormat: z.string().trim().max(40).default("RE-{YYYY}-{NNN}"),
  intro: z.string().max(1000).default("vielen Dank für die Zusammenarbeit. Für unseren Auftritt stellen wir folgende Leistungen in Rechnung:"),
  footer: z.string().max(500).default(""),
  logoUrl: z.string().max(300).nullable().default(null),
  accentColor: z.string().regex(/^#[0-9a-fA-F]{6}$/).default("#0e7490"),
});

export type InvoiceSettings = z.infer<typeof invoiceSettingsSchema>;

export function parseInvoiceSettings(value: unknown, bandName = ""): InvoiceSettings {
  const parsed = invoiceSettingsSchema.safeParse(value ?? {});
  const settings = parsed.success ? parsed.data : invoiceSettingsSchema.parse({});
  return { ...settings, issuerName: settings.issuerName || bandName };
}

/* ---------------- Invoice data ---------------- */

export const recipientSchema = z.object({
  name: z.string().trim().max(120).default(""),
  company: z.string().trim().max(120).default(""),
  street: z.string().trim().max(120).default(""),
  zip: z.string().trim().max(16).default(""),
  city: z.string().trim().max(80).default(""),
  country: z.string().trim().max(60).default(""),
  email: z.string().trim().max(200).default(""),
  vatId: z.string().trim().max(20).default(""),
});

export const itemSchema = z.object({
  description: z.string().trim().min(1, "Jede Position braucht eine Beschreibung.").max(300),
  quantity: z.number().min(0).max(100000),
  unit: z.string().trim().max(20).default("Pauschal"),
  unitPriceCents: z.number().int().min(-100_000_000).max(100_000_000),
  vatRate: z.number().min(0).max(30).default(0),
});

export type InvoiceRecipient = z.infer<typeof recipientSchema>;
export type InvoiceItem = z.infer<typeof itemSchema>;

export { computeTotals, formatInvoiceNumber, numberRestartsYearly };

/**
 * Mandatory information according to § 14 Abs. 4 UStG – an invoice can only be issued when nothing is missing.
 * Returns human-readable German labels of the missing fields.
 */
export function missingMandatoryFields(input: {
  issuer: InvoiceSettings;
  recipient: InvoiceRecipient;
  items: InvoiceItem[];
  serviceDate: Date | null;
  smallBusiness: boolean;
  reverseCharge: boolean;
  notes?: string | null;
}): string[] {
  const missing: string[] = [];
  const { issuer, recipient } = input;
  if (!issuer.issuerName) missing.push("Name des Rechnungsstellers");
  if (!issuer.street || !issuer.zip || !issuer.city) missing.push("Vollständige Anschrift des Rechnungsstellers");
  if (!issuer.taxNumber && !issuer.vatId) missing.push("Steuernummer oder USt-IdNr. des Rechnungsstellers");
  if (!recipient.name && !recipient.company) missing.push("Name bzw. Firma des Empfängers");
  if (!recipient.street || !recipient.zip || !recipient.city) missing.push("Vollständige Anschrift des Empfängers");
  if (input.items.length === 0) missing.push("Mindestens eine Position (Menge und Art der Leistung)");
  if (!input.serviceDate) missing.push("Leistungsdatum bzw. Leistungszeitraum");
  if (input.reverseCharge && !recipient.vatId) missing.push("USt-IdNr. des Empfängers (für Reverse Charge)");
  if (input.reverseCharge && !issuer.vatId) missing.push("Eigene USt-IdNr. (für Reverse Charge)");
  if (!input.smallBusiness && !input.reverseCharge && input.items.some((item) => item.vatRate === 0) && !input.notes?.trim()) {
    missing.push("Hinweis auf die Steuerbefreiung der 0-%-Positionen (unter „Hinweise“)");
  }
  return missing;
}

/* ---------------- PDF ---------------- */

const MM = 2.8346; // points per millimetre
const A4: [number, number] = [210 * MM, 297 * MM];
const INK = rgb(0.1, 0.1, 0.12);
const MUTED = rgb(0.42, 0.42, 0.47);
const LINE = rgb(0.86, 0.86, 0.89);
export type InvoiceLanguage = "de" | "en";

/** Fixed texts of the invoice document. German is the default (§ 14 UStG); English for clients abroad. */
const DOC_TEXT = {
  de: {
    intl: "de-DE",
    invoice: "Rechnung", cancellation: "Stornorechnung", cancelledInvoice: "Rechnung (storniert)", draft: "Entwurf", draftTitle: "(Entwurf)",
    number: "Rechnungsnummer", date: "Rechnungsdatum", serviceDate: "Leistungsdatum", due: "Fällig am", clientVat: "USt-IdNr. Kunde", no: "Nr.",
    hello: (name: string) => `Hallo ${name},`, dear: "Sehr geehrte Damen und Herren,",
    cancelIntro: (number: string) => `hiermit stornieren wir unsere Rechnung Nr. ${number} vollständig. Die Beträge werden mit umgekehrtem Vorzeichen ausgewiesen.`,
    defaultIntro: null as string | null,
    pos: "Pos.", description: "Beschreibung", quantity: "Menge", unitPrice: "Einzelpreis", vat: "USt.", amount: "Betrag",
    netAt: (rate: string) => `Netto zu ${rate} %`, net: "Nettobetrag", plusVat: (rate: string) => `zzgl. ${rate} % USt.`,
    total: "Rechnungsbetrag", gross: "Gesamtbetrag (brutto)",
    reverseCharge: (own: string, client: string) => `Steuerschuldnerschaft des Leistungsempfängers (Reverse Charge, § 13b UStG / Art. 196 MwStSystRL). USt-IdNr. Leistender: ${own} · USt-IdNr. Leistungsempfänger: ${client}.`,
    smallBusiness: "Gemäß § 19 UStG wird keine Umsatzsteuer berechnet (Kleinunternehmerregelung).",
    refund: "Bereits gezahlte Beträge erstatten wir auf das uns bekannte Konto.",
    paid: "Der Rechnungsbetrag wurde bereits beglichen – vielen Dank!",
    pay: (due: string, account: string) => `Bitte überweise den Betrag${due ? ` bis zum ${due}` : ""} unter Angabe der Rechnungsnummer${account ? ` auf folgendes Konto: ${account}.` : "."}`,
    girocode: "GiroCode – mit der Banking-App scannen", reference: "Rechnung",
    phone: "Tel.", taxNumber: "Steuernr.", vatId: "USt-IdNr.", holder: "Inhaber:",
    watermarkDraft: "ENTWURF", watermarkCancelled: "STORNIERT", page: (index: number, total: number) => `Seite ${index} von ${total}`,
    units: {} as Record<string, string>,
    domesticCountry: "Deutschland",
  },
  en: {
    intl: "en-GB",
    invoice: "Invoice", cancellation: "Cancellation invoice", cancelledInvoice: "Invoice (cancelled)", draft: "Draft", draftTitle: "(draft)",
    number: "Invoice number", date: "Invoice date", serviceDate: "Date of service", due: "Due date", clientVat: "Client VAT ID", no: "No.",
    hello: (name: string) => `Dear ${name},`, dear: "Dear Sir or Madam,",
    cancelIntro: (number: string) => `we hereby cancel our invoice no. ${number} in full. The amounts are shown with reversed signs.`,
    defaultIntro: "thank you for working with us. For our performance we invoice the following services:" as string | null,
    pos: "Item", description: "Description", quantity: "Qty", unitPrice: "Unit price", vat: "VAT", amount: "Amount",
    netAt: (rate: string) => `Net at ${rate} %`, net: "Net amount", plusVat: (rate: string) => `plus ${rate} % VAT`,
    total: "Invoice total", gross: "Total (gross)",
    reverseCharge: (own: string, client: string) => `Reverse charge – the recipient of the service is liable for VAT (Art. 196 Council Directive 2006/112/EC, § 13b UStG). Supplier VAT ID: ${own} · Recipient VAT ID: ${client}.`,
    smallBusiness: "No VAT is charged pursuant to § 19 UStG (German small business regulation).",
    refund: "Any amounts already paid will be refunded to the account known to us.",
    paid: "This invoice has already been paid – thank you!",
    pay: (due: string, account: string) => `Please transfer the amount${due ? ` by ${due}` : ""}, quoting the invoice number${account ? `, to the following account: ${account}.` : "."}`,
    girocode: "GiroCode – scan with your banking app", reference: "Invoice",
    phone: "Phone", taxNumber: "Tax no.", vatId: "VAT ID", holder: "Account holder:",
    watermarkDraft: "DRAFT", watermarkCancelled: "CANCELLED", page: (index: number, total: number) => `Page ${index} of ${total}`,
    // Default units of the editor, printed in English
    units: { Pauschal: "flat rate", "Std.": "hrs", "Stk.": "pcs", "Tag(e)": "day(s)" } as Record<string, string>,
    domesticCountry: "",
  },
};

const euroFormats = { de: new Intl.NumberFormat("de-DE", { style: "currency", currency: "EUR" }), en: new Intl.NumberFormat("en-GB", { style: "currency", currency: "EUR" }) };

function hexToRgb(hex: string) {
  const value = Number.parseInt(hex.slice(1), 16);
  return rgb(((value >> 16) & 255) / 255, ((value >> 8) & 255) / 255, (value & 255) / 255);
}

function draw(page: PDFPage, value: string, x: number, y: number, font: PDFFont, size: number, color = INK, align: "left" | "right" = "left") {
  const text = toWinAnsi(value);
  const width = font.widthOfTextAtSize(text, size);
  page.drawText(text, { x: align === "right" ? x - width : x, y, font, size, color });
}

/** One-line text that must stay inside its box: shrinks down to 60 %, then gets an ellipsis. */
function drawFitted(page: PDFPage, value: string, x: number, y: number, font: PDFFont, size: number, maxWidth: number, color = INK, align: "left" | "right" = "left") {
  let text = toWinAnsi(value);
  let fitted = size;
  while (fitted > size * 0.6 && font.widthOfTextAtSize(text, fitted) > maxWidth) fitted -= 0.25;
  if (font.widthOfTextAtSize(text, fitted) > maxWidth) {
    while (text.length > 1 && font.widthOfTextAtSize(`${text}...`, fitted) > maxWidth) text = text.slice(0, -1);
    text = `${text.trimEnd()}...`;
  }
  draw(page, text, x, y, font, fitted, color, align);
}

/** Splits words that are wider than the column (long URLs, compound words). */
function breakWord(word: string, font: PDFFont, size: number, maxWidth: number): string[] {
  if (font.widthOfTextAtSize(word, size) <= maxWidth) return [word];
  const parts: string[] = [];
  let part = "";
  for (const char of word) {
    if (part && font.widthOfTextAtSize(part + char, size) > maxWidth) {
      parts.push(part);
      part = char;
    } else {
      part += char;
    }
  }
  return part ? [...parts, part] : parts;
}

function wrap(value: string, font: PDFFont, size: number, maxWidth: number): string[] {
  const lines: string[] = [];
  for (const paragraph of toWinAnsiLines(value)) {
    let line = "";
    for (const word of paragraph.split(/\s+/).flatMap((entry) => breakWord(entry, font, size, maxWidth))) {
      const candidate = line ? `${line} ${word}` : word;
      if (font.widthOfTextAtSize(candidate, size) > maxWidth && line) {
        lines.push(line);
        line = word;
      } else {
        line = candidate;
      }
    }
    lines.push(line);
  }
  return lines;
}

/** EPC QR code ("GiroCode") – banking apps fill in the transfer automatically. */
export function giroCodePayload(args: { name: string; iban: string; bic: string; amountCents: number; reference: string }): string | null {
  const iban = args.iban.replace(/\s+/g, "").toUpperCase();
  if (!/^[A-Z]{2}\d{2}[A-Z0-9]{10,30}$/.test(iban) || args.amountCents <= 0) return null;
  return ["BCD", "002", "1", "SCT", args.bic.replace(/\s+/g, "").toUpperCase(), args.name.slice(0, 70), iban, `EUR${(args.amountCents / 100).toFixed(2)}`, "", "", args.reference.slice(0, 140), ""].join("\n");
}

async function embedLogo(pdf: PDFDocument, logoUrl: string | null): Promise<PDFImage | null> {
  if (!logoUrl) return null;
  const file = resolveUploadPath(logoUrl);
  if (!file) return null;
  try {
    const bytes = await readFile(file);
    if (bytes[0] === 0x89 && bytes[1] === 0x50) return await pdf.embedPng(bytes);
    if (bytes[0] === 0xff && bytes[1] === 0xd8) return await pdf.embedJpg(bytes);
  } catch {
    // missing file – render without logo
  }
  return null;
}

export type InvoicePdfInput = {
  number: string | null;
  status: string;
  issueDate: Date | null;
  serviceDate: Date | null;
  serviceDateTo: Date | null;
  dueDate: Date | null;
  recipient: InvoiceRecipient;
  items: InvoiceItem[];
  intro: string | null;
  notes: string | null;
  smallBusiness: boolean;
  reverseCharge: boolean;
  cancelsNumber: string | null;
  issuer: InvoiceSettings;
  language?: InvoiceLanguage;
};

export async function renderInvoicePdf(input: InvoicePdfInput): Promise<Uint8Array> {
  const language: InvoiceLanguage = input.language === "en" ? "en" : "de";
  const L = DOC_TEXT[language];
  const money = (cents: number) => euroFormats[language].format(cents / 100);
  const dateDe = (value: Date | string | null | undefined) => (value ? new Date(value).toLocaleDateString(L.intl, { timeZone: "UTC", day: "2-digit", month: "2-digit", year: "numeric" }) : "");
  const pdf = await PDFDocument.create();
  const issuer = input.issuer;
  pdf.setTitle(`${L.invoice} ${input.number ?? L.draftTitle} – ${issuer.issuerName}`);
  pdf.setAuthor(issuer.issuerName);
  const font = await pdf.embedFont(StandardFonts.Helvetica);
  const bold = await pdf.embedFont(StandardFonts.HelveticaBold);
  const accent = hexToRgb(issuer.accentColor);
  const logo = await embedLogo(pdf, issuer.logoUrl);
  const left = 25 * MM;
  const right = A4[0] - 20 * MM;
  const width = right - left;
  let page = pdf.addPage(A4);
  const totals = computeTotals(input.items, input.smallBusiness, input.reverseCharge);
  const noVat = input.smallBusiness || input.reverseCharge;
  const title = input.cancelsNumber ? L.cancellation : input.status === "cancelled" ? L.cancelledInvoice : L.invoice;

  const drawFooter = (target: PDFPage) => {
    const top = 26 * MM;
    target.drawLine({ start: { x: left, y: top }, end: { x: right, y: top }, thickness: 0.6, color: LINE });
    const columns = [
      [issuer.issuerName, issuer.issuerContact, issuer.street, [issuer.zip, issuer.city].filter(Boolean).join(" ")],
      [issuer.phone ? `${L.phone} ${issuer.phone}` : "", issuer.email, issuer.website, issuer.taxNumber ? `${L.taxNumber} ${issuer.taxNumber}` : "", issuer.vatId ? `${L.vatId} ${issuer.vatId}` : ""],
      [issuer.bankName, issuer.accountHolder ? `${L.holder} ${issuer.accountHolder}` : "", issuer.iban ? `IBAN ${issuer.iban}` : "", issuer.bic ? `BIC ${issuer.bic}` : ""],
    ].map((column) => column.filter(Boolean));
    const columnWidth = width / 3;
    columns.forEach((column, index) => {
      column.slice(0, 5).forEach((line, row) => drawFitted(target, line, left + index * columnWidth, top - 10 - row * 9, font, 7, columnWidth - 8, MUTED));
    });
  };

  /* Header: logo + issuer */
  const headerTop = A4[1] - 18 * MM;
  if (logo) {
    const scale = Math.min((22 * MM) / logo.height, (55 * MM) / logo.width);
    page.drawImage(logo, { x: left, y: headerTop - logo.height * scale, width: logo.width * scale, height: logo.height * scale });
  } else {
    wrap(issuer.issuerName, bold, 18, 90 * MM).slice(0, 3).forEach((line, index) => draw(page, line, left, headerTop - 16 - index * 21, bold, 18, accent));
  }
  const issuerLines = [issuer.issuerName, issuer.issuerContact, issuer.street, [issuer.zip, issuer.city].filter(Boolean).join(" "), issuer.email, issuer.phone].filter(Boolean);
  // Names and addresses are mandatory information (§ 14 UStG): they wrap, they are never cut off.
  let issuerY = headerTop - 6;
  issuerLines.forEach((entry, index) => {
    const face = index === 0 ? bold : font;
    const size = index === 0 ? 10 : 9;
    for (const line of wrap(entry, face, size, 70 * MM)) {
      draw(page, line, right, issuerY, face, size, index === 0 ? INK : MUTED, "right");
      issuerY -= 11;
    }
  });

  /* DIN 5008 (form B) address field: 45 mm from top, sender line above */
  const addressTop = A4[1] - 45 * MM;
  const senderLine = [issuer.issuerName, issuer.street, [issuer.zip, issuer.city].filter(Boolean).join(" ")].filter(Boolean).join(" · ");
  drawFitted(page, senderLine, left, addressTop + 2, font, 7, 85 * MM, MUTED);
  page.drawLine({ start: { x: left, y: addressTop - 1 }, end: { x: left + 85 * MM, y: addressTop - 1 }, thickness: 0.4, color: LINE });
  const recipient = input.recipient;
  const recipientLines = [recipient.company, recipient.name, recipient.street, [recipient.zip, recipient.city].filter(Boolean).join(" "), recipient.country && recipient.country !== L.domesticCountry ? recipient.country : ""].filter(Boolean);
  let recipientY = addressTop - 16;
  recipientLines.forEach((entry, index) => {
    const face = index === 0 ? bold : font;
    for (const line of wrap(entry, face, 10.5, 85 * MM)) {
      draw(page, line, left, recipientY, face, 10.5);
      recipientY -= 13;
    }
  });

  /* Info block (right) */
  const infoRows: Array<[string, string]> = [
    [L.number, input.number ?? L.draft],
    [L.date, dateDe(input.issueDate ?? new Date())],
    [L.serviceDate, input.serviceDateTo ? `${dateDe(input.serviceDate)} – ${dateDe(input.serviceDateTo)}` : dateDe(input.serviceDate)],
    [L.due, dateDe(input.dueDate)],
    ...(recipient.vatId ? [[L.clientVat, recipient.vatId] as [string, string]] : []),
  ];
  const infoTop = Math.min(addressTop - 16, issuerY - 10);
  infoRows.filter(([, value]) => value).forEach(([label, value], index) => {
    const y = infoTop - index * 14;
    draw(page, label, right - 40 * MM, y, font, 8.5, MUTED, "right");
    draw(page, value, right, y, label === L.number ? bold : font, 9.5, INK, "right");
  });

  /** Text above the footer; continues on a new page when the current one is full. */
  const BOTTOM = 32 * MM;
  let y = A4[1] - 103 * MM;
  const writeText = (text: string, size: number, lineHeight: number, maxWidth: number, color = INK) => {
    for (const line of wrap(text, font, size, maxWidth)) {
      if (y < BOTTOM) {
        page = pdf.addPage(A4);
        y = A4[1] - 25 * MM;
      }
      draw(page, line, left, y, font, size, color);
      y -= lineHeight;
    }
  };

  /* Title */
  draw(page, title, left, y, bold, 20, INK);
  if (input.number) draw(page, `${L.no} ${input.number}`, left + bold.widthOfTextAtSize(title, 20) + 10, y + 1, font, 12, MUTED);
  page.drawRectangle({ x: left, y: y - 9, width: 28, height: 3, color: accent });
  y -= 30;
  const greeting = recipient.name ? L.hello(recipient.name.split(" ")[0]) : L.dear;
  draw(page, greeting, left, y, font, 10);
  y -= 15;
  const introText = input.cancelsNumber
    ? L.cancelIntro(input.cancelsNumber)
    : input.intro || L.defaultIntro || issuer.intro;
  writeText(introText, 10, 14, width);
  y -= 10;

  /* Items table */
  const columns = { pos: left, description: left + 10 * MM, quantity: right - 78 * MM, price: right - 40 * MM, vat: right - 26 * MM, total: right };
  const header = (target: PDFPage, top: number) => {
    target.drawRectangle({ x: left - 4, y: top - 6, width: width + 8, height: 20, color: rgb(0.96, 0.96, 0.97) });
    draw(target, L.pos, columns.pos, top, bold, 8.5, MUTED);
    draw(target, L.description, columns.description, top, bold, 8.5, MUTED);
    draw(target, L.quantity, columns.quantity, top, bold, 8.5, MUTED, "right");
    draw(target, L.unitPrice, columns.price, top, bold, 8.5, MUTED, "right");
    if (!noVat) draw(target, L.vat, columns.vat, top, bold, 8.5, MUTED, "right");
    draw(target, L.amount, columns.total, top, bold, 8.5, MUTED, "right");
  };
  if (y < 90 * MM) {
    page = pdf.addPage(A4);
    y = A4[1] - 25 * MM;
  }
  header(page, y);
  y -= 24;
  input.items.forEach((item, index) => {
    const descriptionLines = wrap(item.description, font, 10, columns.quantity - columns.description - 22 * MM);
    const needed = descriptionLines.length * 13 + 12;
    if (y - needed < 75 * MM) {
      page = pdf.addPage(A4);
      y = A4[1] - 25 * MM;
      header(page, y);
      y -= 24;
    }
    draw(page, String(index + 1), columns.pos, y, font, 10, MUTED);
    descriptionLines.forEach((line, row) => draw(page, line, columns.description, y - row * 13, row === 0 ? font : font, 10));
    const quantity = Number.isInteger(item.quantity) ? String(item.quantity) : item.quantity.toLocaleString(L.intl);
    draw(page, `${quantity} ${L.units[item.unit] ?? item.unit}`.trim(), columns.quantity, y, font, 10, INK, "right");
    draw(page, money(item.unitPriceCents), columns.price, y, font, 10, INK, "right");
    if (!noVat) draw(page, `${item.vatRate.toLocaleString(L.intl)} %`, columns.vat, y, font, 10, MUTED, "right");
    draw(page, money(totals.lines[index]), columns.total, y, font, 10, INK, "right");
    y -= descriptionLines.length * 13 + 6;
    page.drawLine({ start: { x: left, y }, end: { x: right, y }, thickness: 0.4, color: LINE });
    y -= 14;
  });

  /* Totals */
  if (y < 95 * MM) {
    page = pdf.addPage(A4);
    y = A4[1] - 30 * MM;
  }
  const labelX = right - 62 * MM;
  const totalRow = (label: string, value: string, strong = false) => {
    draw(page, label, labelX, y, strong ? bold : font, strong ? 11 : 10, strong ? INK : MUTED);
    draw(page, value, right, y, strong ? bold : font, strong ? 11 : 10, INK, "right");
    y -= strong ? 18 : 15;
  };
  if (totals.vatGroups.length > 1) {
    for (const group of totals.vatGroups) totalRow(L.netAt(group.rate.toLocaleString(L.intl)), money(group.baseCents));
  } else {
    totalRow(L.net, money(totals.netCents));
  }
  for (const group of totals.vatGroups) totalRow(L.plusVat(group.rate.toLocaleString(L.intl)), money(group.vatCents));
  page.drawLine({ start: { x: labelX, y: y + 8 }, end: { x: right, y: y + 8 }, thickness: 0.8, color: INK });
  y -= 4;
  totalRow(noVat ? L.total : L.gross, money(totals.grossCents), true);
  y -= 6;
  const taxNote = input.reverseCharge
    ? L.reverseCharge(issuer.vatId, recipient.vatId)
    : input.smallBusiness
      ? L.smallBusiness
      : null;
  if (taxNote) writeText(taxNote, 9, 12, width, MUTED);

  /* Payment */
  y -= 10;
  const payment = input.cancelsNumber
    ? L.refund
    : input.status === "paid"
    ? L.paid
    : L.pay(input.dueDate ? dateDe(input.dueDate) : "", issuer.iban ? `${issuer.accountHolder || issuer.issuerName}, IBAN ${issuer.iban}${issuer.bic ? `, BIC ${issuer.bic}` : ""}${issuer.bankName ? ` (${issuer.bankName})` : ""}` : "");
  const qrPayload = input.status !== "paid" && input.status !== "cancelled" && !input.cancelsNumber
    ? giroCodePayload({ name: issuer.accountHolder || issuer.issuerName, iban: issuer.iban, bic: issuer.bic, amountCents: totals.grossCents, reference: input.number ? `${L.reference} ${input.number}` : L.reference })
    : null;
  const textWidth = qrPayload ? width - 34 * MM : width;
  // The GiroCode needs its full height above the footer.
  if (qrPayload && y < 62 * MM) {
    page = pdf.addPage(A4);
    y = A4[1] - 25 * MM;
  }
  const paymentTop = y;
  const paymentPage = page;
  writeText(payment, 10, 14, textWidth);
  if (input.notes) {
    y -= 6;
    writeText(input.notes, 9.5, 13, textWidth, MUTED);
  }
  if (issuer.footer) {
    y -= 6;
    writeText(issuer.footer, 9.5, 13, textWidth, MUTED);
  }
  if (qrPayload) {
    const png = await QRCode.toBuffer(qrPayload, { type: "png", errorCorrectionLevel: "M", margin: 1, width: 300 });
    const image = await pdf.embedPng(png);
    const size = 28 * MM;
    paymentPage.drawImage(image, { x: right - size, y: paymentTop - size + 10, width: size, height: size });
    draw(paymentPage, L.girocode, right - size / 2 - font.widthOfTextAtSize(L.girocode, 6.5) / 2, paymentTop - size + 2, font, 6.5, MUTED);
  }

  if (input.status === "draft" || input.status === "cancelled") {
    const label = input.status === "draft" ? L.watermarkDraft : L.watermarkCancelled;
    for (const target of pdf.getPages()) {
      target.drawText(label, { x: 60 * MM, y: 120 * MM, size: 72, font: bold, color: rgb(0.85, 0.2, 0.2), opacity: 0.12, rotate: { type: "degrees" as never, angle: 35 } as never });
    }
  }
  pdf.getPages().forEach((target, index, all) => {
    drawFooter(target);
    if (all.length > 1) draw(target, L.page(index + 1, all.length), right, 12 * MM, font, 7, MUTED, "right");
  });
  return pdf.save();
}
