"use client";

import useSWR from "swr";
import { CalendarDays, Lightbulb, ListMusic, Music2, RotateCcw, Trash2 } from "lucide-react";
import { api, errorMessage } from "@/lib/client/api";
import { formatDate, formatRelative } from "@/lib/client/format";
import { useRevalidate } from "@/lib/client/mutations";
import { useSession } from "@/components/providers/session";
import { Button } from "@/components/ui/button";
import { EmptyState, PageHeader, SkeletonList } from "@/components/ui/display";
import { useConfirm, useToast } from "@/components/ui/feedback";
import { t } from "@/lib/i18n";

type TrashEntry = { id: string; kind: "song" | "setlist" | "event" | "idea"; title: string; deletedAt: string; deletedBy: string | null; expiresAt: string };

const ICON = { song: <Music2 />, setlist: <ListMusic />, event: <CalendarDays />, idea: <Lightbulb /> };

export function TrashView() {
  const { bandId, can } = useSession();
  const { data, isLoading, mutate } = useSWR<{ items: TrashEntry[] }>(bandId ? `/api/bands/${bandId}/trash` : null);
  const confirm = useConfirm();
  const toast = useToast();
  const revalidate = useRevalidate();

  const run = async (action: () => Promise<unknown>, message: string) => {
    try {
      await action();
      await mutate();
      void revalidate("/api/songs", "/api/setlists", "/api/events", "/api/calendar", "/api/ideas");
      toast.success(message);
    } catch (error) {
      toast.error(errorMessage(error));
    }
  };

  const purge = async (entry: TrashEntry) => {
    if (!(await confirm({ title: t("„{0}“ endgültig löschen?", { 0: entry.title }), description: t("Aufnahmen und Dateien werden ebenfalls gelöscht."), confirmLabel: t("Endgültig löschen"), tone: "danger" }))) return;
    await run(() => api.delete(`/api/bands/${bandId}/trash/${entry.id}`), t("Endgültig gelöscht."));
  };

  return (
    <>
      <PageHeader title={t("Papierkorb")} description={t("Gelöschte Songs, Setlists, Termine und Ideen lassen sich 30 Tage lang mit allem Drum und Dran wiederherstellen.")} />
      {isLoading ? <SkeletonList rows={4} /> : !data?.items.length ? (
        <EmptyState icon={<Trash2 />} title={t("Der Papierkorb ist leer")} description={t("Hier landet, was ihr löscht.")} />
      ) : (
        <ul className="card divide-y divide-border">
          {data.items.map((entry) => (
            <li key={entry.id} className="flex items-center gap-3 px-4 py-3">
              <span className="text-muted [&_svg]:size-4">{ICON[entry.kind]}</span>
              <div className="min-w-0 flex-1">
                <p className="truncate text-sm font-medium">{entry.title}</p>
                <p className="truncate text-xs text-muted">{[entry.deletedBy, formatRelative(entry.deletedAt), t("bis {0}", { 0: formatDate(entry.expiresAt) })].filter(Boolean).join(" · ")}</p>
              </div>
              <Button size="sm" icon={<RotateCcw />} onClick={() => void run(() => api.post(`/api/bands/${bandId}/trash/${entry.id}`), t("Wiederhergestellt."))}><span className="hidden sm:inline">{t("Wiederherstellen")}</span></Button>
              {can("band.manage") ? <Button size="icon-sm" variant="ghost" aria-label={t("Endgültig löschen")} onClick={() => void purge(entry)}><Trash2 /></Button> : null}
            </li>
          ))}
        </ul>
      )}
    </>
  );
}
