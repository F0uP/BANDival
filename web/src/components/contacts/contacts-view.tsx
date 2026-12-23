"use client";

import { useState } from "react";
import useSWR from "swr";
import { BookUser, Mail, MapPin, Pencil, Phone, Plus, Search, Trash2 } from "lucide-react";
import { api, errorMessage } from "@/lib/client/api";
import type { BandContact, ContactKind } from "@/lib/client/types";
import { useSession } from "@/components/providers/session";
import { Button } from "@/components/ui/button";
import { Badge, Card, EmptyState, PageHeader, SkeletonList } from "@/components/ui/display";
import { Dialog } from "@/components/ui/dialog";
import { Field, Input, Textarea } from "@/components/ui/form";
import { useConfirm, useToast } from "@/components/ui/feedback";
import { Segmented } from "@/components/ui/navigation";
import { t, translatable } from "@/lib/i18n";

export const CONTACT_KIND_LABEL: Record<ContactKind, string> = translatable({ venue: "Location", promoter: "Veranstalter", agency: "Agentur", other: "Sonstige" });

export function contactAddress(contact: Pick<BandContact, "street" | "zip" | "city">): string {
  return [contact.street, [contact.zip, contact.city].filter(Boolean).join(" ")].filter(Boolean).join(", ");
}

type Draft = Omit<BandContact, "id" | "events">;
const EMPTY: Draft = { kind: "promoter", name: "", contactPerson: null, street: null, zip: null, city: null, country: null, email: null, phone: null, vatId: null, notes: null };

/** Create or edit a contact (also used inline from the gig page). */
export function ContactDialog({ open, contact, defaults, onClose, onSaved }: { open: boolean; contact: BandContact | null; defaults?: Partial<Draft>; onClose: () => void; onSaved: (contact: BandContact) => void }) {
  return (
    <Dialog open={open} onClose={onClose} title={contact ? t("Kontakt bearbeiten") : t("Neuer Kontakt")}>
      {open ? <ContactForm key={contact?.id ?? "new"} contact={contact} defaults={defaults} onClose={onClose} onSaved={onSaved} /> : null}
    </Dialog>
  );
}

function ContactForm({ contact, defaults, onClose, onSaved }: { contact: BandContact | null; defaults?: Partial<Draft>; onClose: () => void; onSaved: (contact: BandContact) => void }) {
  const { bandId } = useSession();
  const toast = useToast();
  const [values, setValues] = useState<Draft>(() => (contact
    ? { kind: contact.kind, name: contact.name, contactPerson: contact.contactPerson, street: contact.street, zip: contact.zip, city: contact.city, country: contact.country, email: contact.email, phone: contact.phone, vatId: contact.vatId, notes: contact.notes }
    : { ...EMPTY, ...defaults }));
  const [saving, setSaving] = useState(false);
  const text = (key: Exclude<keyof Draft, "kind" | "name">, label: string, type = "text") => (
    <Field label={label}>{(id) => <Input id={id} type={type} value={values[key] ?? ""} onChange={(event) => setValues((current) => ({ ...current, [key]: event.target.value }))} />}</Field>
  );

  const save = async () => {
    if (!bandId || !values.name.trim()) return;
    setSaving(true);
    try {
      const result = contact
        ? await api.patch<{ contact: BandContact }>(`/api/bands/${bandId}/contacts/${contact.id}`, values)
        : await api.post<{ contact: BandContact }>(`/api/bands/${bandId}/contacts`, values);
      onSaved(result.contact);
      onClose();
    } catch (error) {
      toast.error(errorMessage(error));
    } finally {
      setSaving(false);
    }
  };

  return (
    <form className="space-y-4" onSubmit={(event) => { event.preventDefault(); void save(); }}>
      <Segmented className="w-full" size="sm" value={values.kind} onChange={(kind) => setValues((current) => ({ ...current, kind }))} items={(Object.keys(CONTACT_KIND_LABEL) as ContactKind[]).map((value) => ({ value, label: CONTACT_KIND_LABEL[value] }))} />
      <Field label={t("Name der Firma, des Vereins oder der Location")}>{(id) => <Input id={id} value={values.name} required autoFocus onChange={(event) => setValues((current) => ({ ...current, name: event.target.value }))} />}</Field>
      {text("contactPerson", t("Ansprechpartner:in"))}
      <div className="grid gap-3 sm:grid-cols-2">{text("email", t("E-Mail"), "email")}{text("phone", t("Telefon"), "tel")}</div>
      {text("street", t("Straße und Hausnummer"))}
      <div className="grid grid-cols-[6rem_1fr] gap-3">{text("zip", t("PLZ"))}{text("city", t("Ort"))}</div>
      <div className="grid gap-3 sm:grid-cols-2">{text("country", t("Land"))}{text("vatId", t("USt-IdNr."))}</div>
      <Field label={t("Notizen")} optional>{(id) => <Textarea id={id} rows={3} value={values.notes ?? ""} onChange={(event) => setValues((current) => ({ ...current, notes: event.target.value }))} placeholder={t("Parken, Load-in, Strom, Catering …")} />}</Field>
      <div className="flex justify-end gap-2">
        <Button onClick={onClose}>{t("Abbrechen")}</Button>
        <Button type="submit" variant="primary" loading={saving} disabled={!values.name.trim()}>{t("Speichern")}</Button>
      </div>
    </form>
  );
}

/** Address book: venues, promoters and agencies. Fills the venue of events, gig contacts and invoices. */
export function ContactsView() {
  const { bandId, can } = useSession();
  const { data, isLoading, mutate } = useSWR<{ contacts: BandContact[] }>(bandId ? `/api/bands/${bandId}/contacts` : null);
  const [query, setQuery] = useState("");
  const [dialog, setDialog] = useState<{ contact: BandContact | null } | null>(null);
  const confirm = useConfirm();
  const toast = useToast();
  const manage = can("events.manage");
  const needle = query.trim().toLowerCase();
  const contacts = (data?.contacts ?? []).filter((contact) => !needle || [contact.name, contact.contactPerson, contact.city, contact.email, contact.notes].some((value) => value?.toLowerCase().includes(needle)));

  const remove = async (contact: BandContact) => {
    if (!(await confirm({ title: t("„{0}“ löschen?", { 0: contact.name }), confirmLabel: t("Löschen"), tone: "danger" }))) return;
    try {
      await api.delete(`/api/bands/${bandId}/contacts/${contact.id}`);
      await mutate();
    } catch (error) {
      toast.error(errorMessage(error));
    }
  };

  return (
    <>
      <PageHeader
        title={t("Adressbuch")}
        description={t("Locations, Veranstalter und Agenturen – einmal eintragen, bei Gigs und Rechnungen auswählen.")}
        actions={manage ? <Button variant="primary" icon={<Plus />} onClick={() => setDialog({ contact: null })}>{t("Kontakt")}</Button> : null}
      />
      {isLoading ? <SkeletonList rows={4} /> : !data?.contacts.length ? (
        <EmptyState icon={<BookUser />} title={t("Noch keine Kontakte")} description={t("Trag Veranstalter und Locations ein – Adresse und Ansprechperson landen dann automatisch im Gig und auf der Rechnung.")} action={manage ? <Button variant="primary" icon={<Plus />} onClick={() => setDialog({ contact: null })}>{t("Kontakt anlegen")}</Button> : null} />
      ) : (
        <>
          <div className="relative mb-4 max-w-sm">
            <Search className="pointer-events-none absolute left-3 top-1/2 size-4 -translate-y-1/2 text-subtle" />
            <Input value={query} onChange={(event) => setQuery(event.target.value)} placeholder={t("Name, Ort, Ansprechperson …")} aria-label={t("Suchen")} className="pl-9" />
          </div>
          <ul className="grid gap-3 lg:grid-cols-2">
            {contacts.map((contact) => (
              <li key={contact.id}>
                <Card className="h-full">
                  <div className="flex items-start justify-between gap-2">
                    <div className="min-w-0">
                      <p className="truncate font-medium">{contact.name}</p>
                      {contact.contactPerson ? <p className="truncate text-sm text-muted">{contact.contactPerson}</p> : null}
                    </div>
                    <Badge>{CONTACT_KIND_LABEL[contact.kind]}</Badge>
                  </div>
                  <div className="mt-3 space-y-1 text-sm text-muted">
                    {contact.email ? <a href={`mailto:${contact.email}`} className="flex items-center gap-2 hover:text-fg"><Mail className="size-3.5 shrink-0" /><span className="truncate">{contact.email}</span></a> : null}
                    {contact.phone ? <a href={`tel:${contact.phone}`} className="flex items-center gap-2 hover:text-fg"><Phone className="size-3.5 shrink-0" />{contact.phone}</a> : null}
                    {contactAddress(contact) ? <p className="flex items-center gap-2"><MapPin className="size-3.5 shrink-0" />{contactAddress(contact)}</p> : null}
                    {contact.notes ? <p className="whitespace-pre-wrap pt-1 text-xs">{contact.notes}</p> : null}
                  </div>
                  <div className="mt-3 flex items-center justify-between">
                    <span className="text-xs text-subtle">{contact.events ? t("{0} Termine", { 0: contact.events }) : ""}</span>
                    {manage ? (
                      <span className="flex gap-1">
                        <Button size="icon-sm" variant="ghost" aria-label={t("Bearbeiten")} onClick={() => setDialog({ contact })}><Pencil /></Button>
                        <Button size="icon-sm" variant="ghost" aria-label={t("Löschen")} onClick={() => void remove(contact)}><Trash2 /></Button>
                      </span>
                    ) : null}
                  </div>
                </Card>
              </li>
            ))}
          </ul>
        </>
      )}
      <ContactDialog open={dialog !== null} contact={dialog?.contact ?? null} onClose={() => setDialog(null)} onSaved={() => void mutate()} />
    </>
  );
}
