"use client";

import Link from "next/link";
import { useState, useSyncExternalStore } from "react";
import useSWR from "swr";
import { AlertTriangle, ArrowRight, Check, X } from "lucide-react";
import { api, errorMessage } from "@/lib/client/api";
import { cn } from "@/lib/client/cn";
import { formatDate } from "@/lib/client/format";
import { enablePush, getPushState } from "@/lib/client/push";
import { useSession } from "@/components/providers/session";
import { Button } from "@/components/ui/button";
import { Card, CardHeader } from "@/components/ui/display";
import { useToast } from "@/components/ui/feedback";
import { t } from "@/lib/i18n";

type AttentionItem = { id: string; kind: string; priority: number; title: string; at: string | null; count?: number; url: string };

function describe(item: AttentionItem): string {
  const values = { 0: item.title, 1: item.count ?? 0 };
  switch (item.kind) {
    case "gig_dropout": return t("{0}: {1} Absage(n)", values);
    case "rsvp_missing": return t("{0}: {1} ohne Antwort", values);
    case "gig_without_setlist": return t("{0}: noch keine Setlist", values);
    case "gig_without_times": return t("{0}: Load-in fehlt", values);
    case "gig_without_contact": return t("{0}: Kontakt fehlt", values);
    case "invoice_overdue": return t("Rechnung {0} ist überfällig", values);
    case "fee_open": return t("{0}: Gage noch offen", values);
    case "merge_conflicts": return t("{1} offene Merge-Konflikte", values);
    case "invites_expiring": return t("{1} Einladungen laufen bald ab", values);
    default: return item.title;
  }
}

/** "Braucht deine Aufmerksamkeit" – only for owners and admins, only when there is something to do. */
export function AttentionCard() {
  const { bandId, can } = useSession();
  const { data } = useSWR<{ items: AttentionItem[] }>(bandId && can("band.manage") ? `/api/bands/${bandId}/attention` : null);
  const [all, setAll] = useState(false);
  const items = data?.items ?? [];
  if (items.length === 0) return null;
  return (
    <Card>
      <CardHeader title={t("Braucht deine Aufmerksamkeit")} icon={<AlertTriangle />} action={<span className="type-meta text-muted">{items.length}</span>} />
      <ul className="-mx-2">
        {(all ? items : items.slice(0, 5)).map((item) => (
          <li key={item.id}>
            <Link href={item.url} className="group flex items-center gap-3 rounded-[10px] px-2 py-2 text-sm transition-colors hover:bg-fg/[0.035]">
              <span className={cn("size-2 shrink-0 rounded-full", item.priority <= 1 ? "bg-danger" : item.priority === 2 ? "bg-warning" : "bg-fg/25")} />
              <span className="min-w-0 flex-1 truncate">{describe(item)}</span>
              {item.at ? <span className="type-meta shrink-0 text-[11px] text-muted">{formatDate(item.at)}</span> : null}
              <ArrowRight className="size-3.5 shrink-0 text-subtle opacity-0 transition-opacity group-hover:opacity-100" />
            </Link>
          </li>
        ))}
      </ul>
      {items.length > 5 ? <button type="button" onClick={() => setAll((value) => !value)} className="mt-1 text-xs text-accent-text hover:underline">{all ? t("weniger") : t("Alle {0} anzeigen", { 0: items.length })}</button> : null}
    </Card>
  );
}

const DISMISS_EVENT = "bandival:first-steps";
const dismissKey = (bandId: string) => `bandival.firstSteps.${bandId}`;

function subscribe(callback: () => void) {
  window.addEventListener(DISMISS_EVENT, callback);
  return () => window.removeEventListener(DISMISS_EVENT, callback);
}

const INSTRUMENTS = ["Gesang", "Gitarre", "Bass", "Drums", "Keys"];

/** Short checklist for new members – derived from the current state, disappears when everything is done. */
export function FirstStepsCard({ hasAnswered }: { hasAnswered: boolean }) {
  const { band, bandId, refresh } = useSession();
  const toast = useToast();
  const push = useSWR("push-state", getPushState, { revalidateOnFocus: false });
  const calendars = useSWR<{ sources: unknown[] }>(bandId ? "/api/calendar/sources" : null);
  const dismissed = useSyncExternalStore(subscribe, () => {
    try {
      return bandId ? localStorage.getItem(dismissKey(bandId)) === "1" : true;
    } catch {
      return false;
    }
  }, () => true);
  const [busy, setBusy] = useState(false);

  const steps = [
    { id: "instrument", done: Boolean(band?.instrument), label: t("Was spielst du?") },
    { id: "push", done: push.data === undefined || push.data === "enabled" || push.data === "unsupported" || push.data === "denied", label: t("Benachrichtigungen einschalten") },
    { id: "calendar", done: calendars.data === undefined || calendars.data.sources.length > 0, label: t("Privaten Kalender verbinden – belegte Zeiten blocken automatisch"), href: "/app/calendar?sync=1" },
    { id: "rsvp", done: hasAnswered, label: t("Beim nächsten Termin zu- oder absagen"), href: "/app/calendar" },
  ];
  const open = steps.filter((step) => !step.done);
  if (!bandId || dismissed || open.length === 0 || push.data === undefined || calendars.data === undefined) return null;

  const dismiss = () => {
    try {
      localStorage.setItem(dismissKey(bandId), "1");
    } catch {
      /* ignore */
    }
    window.dispatchEvent(new Event(DISMISS_EVENT));
  };

  const chooseInstrument = async (instrument: string) => {
    setBusy(true);
    try {
      await api.patch(`/api/bands/${bandId}/members/me`, { instrumentPrimary: instrument });
      await refresh();
    } catch (error) {
      toast.error(errorMessage(error));
    } finally {
      setBusy(false);
    }
  };

  return (
    <Card>
      <CardHeader
        title={t("Erste Schritte")}
        description={t("{0} von {1} erledigt", { 0: steps.length - open.length, 1: steps.length })}
        action={<Button size="icon-sm" variant="ghost" onClick={dismiss} aria-label={t("Ausblenden")}><X /></Button>}
      />
      <ul className="space-y-3">
        {steps.map((step) => (
          <li key={step.id} className="flex items-start gap-3 text-sm">
            <span className={cn("mt-0.5 flex size-4 shrink-0 items-center justify-center rounded-full border", step.done ? "border-success bg-success text-white" : "border-fg/25")}>{step.done ? <Check className="size-3" /> : null}</span>
            <div className="min-w-0 flex-1">
              {step.href && !step.done ? <Link href={step.href} className="hover:underline">{step.label}</Link> : <span className={cn(step.done && "text-muted line-through")}>{step.label}</span>}
              {step.id === "instrument" && !step.done ? (
                <div className="mt-2 flex flex-wrap gap-1.5">
                  {INSTRUMENTS.map((instrument) => <Button key={instrument} size="sm" disabled={busy} onClick={() => void chooseInstrument(instrument)}>{t(instrument)}</Button>)}
                </div>
              ) : null}
              {step.id === "push" && !step.done ? (
                <div className="mt-2"><Button size="sm" onClick={() => void enablePush().then(() => push.mutate()).catch((error) => toast.error(errorMessage(error)))}>{t("Einschalten")}</Button></div>
              ) : null}
            </div>
          </li>
        ))}
      </ul>
    </Card>
  );
}
