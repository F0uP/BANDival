"use client";

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useRouter } from "next/navigation";
import { FileMusic } from "lucide-react";
import { api, errorMessage } from "@/lib/client/api";
import { saveDoc } from "@/lib/client/sync";
import { mergePreferOurs, type DocSpec, type FieldSpec } from "@/lib/merge/document";
import { DOC_SPECS } from "@/lib/merge/specs";
import type { SongScoreRecord } from "@/lib/client/types";
import { useSongScore } from "@/lib/client/hooks";
import { useRevalidate } from "@/lib/client/mutations";
import { sanitizeScore, type ScoreDoc } from "@/lib/notation/model";
import { Button } from "@/components/ui/button";
import { EmptyState, Skeleton } from "@/components/ui/display";
import { useConfirm, useToast } from "@/components/ui/feedback";
import { useSession } from "@/components/providers/session";
import { ScoreEditor } from "@/components/notation/score-editor";
import { t } from "@/lib/i18n";

type SaveState = "saved" | "saving" | "dirty" | "error" | "offline" | "conflict";

/** Field spec of the notation document itself (events merged per note id). */
const SCORE_DATA_SPEC = (DOC_SPECS.score.data as Extract<FieldSpec, { kind: "object" }>).fields as DocSpec;

/** Full-page notation editor with debounced autosave and conflict detection. */
export function ScorePageView({ songId, scoreId }: { songId: string; scoreId: string }) {
  const router = useRouter();
  const { band } = useSession();
  const { data, error, isLoading } = useSongScore(songId, scoreId);
  const [title, setTitle] = useState<string | null>(null);
  const [saveState, setSaveState] = useState<SaveState>("saved");
  const pending = useRef<{ doc?: ScoreDoc; title?: string } | null>(null);
  /** Revision the editor content is based on – the server merges others' edits per note (git-like). */
  const baseRevision = useRef<number | null>(null);
  /** Latest document of the editor (also while a save is running). */
  const latestDoc = useRef<ScoreDoc | null>(null);
  const [rebased, setRebased] = useState<{ key: number; doc: ScoreDoc } | null>(null);
  const timer = useRef<number>(0);
  /** Document at baseRevision (needed to rebase local edits onto the server state). */
  const baseDoc = useRef<ScoreDoc | null>(null);
  /** The running save – saves are strictly sequential, a second one would carry a stale base revision. */
  const inFlight = useRef<Promise<void> | null>(null);
  /** After a merge conflict autosave pauses (every further save would only create another conflict). */
  const [conflictId, setConflictId] = useState<string | null>(null);
  const paused = useRef(false);
  const toast = useToast();
  const confirm = useConfirm();
  const revalidate = useRevalidate();
  const readOnly = band?.role === "guest";

  const score = data?.score;
  const initial = useMemo(() => (score ? sanitizeScore(score.data) : null), [score]);

  useEffect(() => {
    if (score && baseRevision.current === null) {
      baseRevision.current = score.revision ?? null;
      baseDoc.current = sanitizeScore(score.data);
    }
  }, [score]);

  const flushRef = useRef<() => Promise<void>>(async () => undefined);

  const saveOnce = useCallback(async () => {
    const changes = pending.current;
    if (!changes || paused.current) return;
    pending.current = null;
    setSaveState("saving");
    try {
      const result = await saveDoc<{ score: SongScoreRecord }>({
        url: `/api/songs/${songId}/scores/${scoreId}`,
        body: {
          ...(changes.doc ? { data: changes.doc } : {}),
          ...(changes.title !== undefined ? { title: changes.title.trim() || "Noten" } : {}),
          baseRevision: baseRevision.current,
        },
        key: `score:${scoreId}`,
        title: changes.title ?? "Noten",
      });
      if (result.status === "queued") {
        setSaveState("offline");
        return;
      }
      if (result.status === "conflict") {
        // Keep what was typed (nothing is lost) and stop autosaving until the user decides.
        pending.current = { ...changes, ...(pending.current ?? {}) };
        paused.current = true;
        setConflictId(result.conflict?.id ?? null);
        setSaveState("conflict");
        toast.error(t("Merge-Konflikt in den Noten – entscheide unter „Konflikte“, wie zusammengeführt wird."));
        return;
      }
      const server = result.data?.score;
      if (server?.revision) baseRevision.current = server.revision;
      if (server) baseDoc.current = sanitizeScore(server.data);
      if (result.status === "merged" && server && changes.doc) {
        // Others edited meanwhile: take over their notes and replay what was typed during the save on top.
        const serverDoc = sanitizeScore(server.data);
        // (re-read: the ref may have been filled while the request was running)
        const meanwhile = pending.current as { doc?: ScoreDoc; title?: string } | null;
        const typedMeanwhile = meanwhile?.doc;
        const next = typedMeanwhile
          ? sanitizeScore(mergePreferOurs(SCORE_DATA_SPEC, changes.doc as unknown as Record<string, unknown>, typedMeanwhile as unknown as Record<string, unknown>, serverDoc as unknown as Record<string, unknown>, { theirsName: "andere" }))
          : serverDoc;
        latestDoc.current = next;
        if (typedMeanwhile && meanwhile) pending.current = { ...meanwhile, doc: next };
        setRebased((current) => ({ key: (current?.key ?? 0) + 1, doc: next }));
        toast.success(t("Änderungen von anderen wurden in deine Noten eingearbeitet."));
      }
      setSaveState(pending.current ? "dirty" : "saved");
    } catch (err) {
      setSaveState("error");
      pending.current = { ...changes, ...(pending.current ?? {}) };
      toast.error(t("Speichern fehlgeschlagen: {0}", { 0: errorMessage(err) }));
    }
  }, [scoreId, songId, toast]);

  /** Sends pending changes; waits for a running save first and then sends what was typed meanwhile. */
  const flush = useCallback(async (): Promise<void> => {
    window.clearTimeout(timer.current);
    while (inFlight.current) await inFlight.current;
    if (!pending.current || paused.current) return;
    const run = saveOnce();
    inFlight.current = run;
    try {
      await run;
    } finally {
      inFlight.current = null;
    }
    if (pending.current && !paused.current) await flushRef.current();
  }, [saveOnce]);
  useEffect(() => {
    flushRef.current = flush;
  }, [flush]);

  /** "Meine Version übernehmen": rebase the local notes onto the current server state (own edits win). */
  const keepMine = useCallback(async () => {
    try {
      const head = await api.get<{ score: SongScoreRecord }>(`/api/songs/${songId}/scores/${scoreId}`);
      const serverDoc = sanitizeScore(head.score.data);
      const mine = latestDoc.current ?? serverDoc;
      const next = sanitizeScore(mergePreferOurs(
        SCORE_DATA_SPEC,
        (baseDoc.current ?? serverDoc) as unknown as Record<string, unknown>,
        mine as unknown as Record<string, unknown>,
        serverDoc as unknown as Record<string, unknown>,
        { theirsName: "andere" },
      ));
      baseRevision.current = head.score.revision ?? baseRevision.current;
      baseDoc.current = serverDoc;
      latestDoc.current = next;
      paused.current = false;
      setConflictId(null);
      pending.current = { ...(pending.current ?? {}), doc: next };
      setRebased((current) => ({ key: (current?.key ?? 0) + 1, doc: next }));
      await flush();
    } catch (err) {
      toast.error(errorMessage(err));
    }
  }, [flush, scoreId, songId, toast]);

  const schedule = useCallback((changes: { doc?: ScoreDoc; title?: string }) => {
    if (changes.doc) latestDoc.current = changes.doc;
    pending.current = { ...pending.current, ...changes };
    setSaveState("dirty");
    window.clearTimeout(timer.current);
    timer.current = window.setTimeout(() => void flush(), 1200);
  }, [flush]);

  // Save on tab close / navigation.
  useEffect(() => {
    const beforeUnload = (event: BeforeUnloadEvent) => {
      if (pending.current) {
        void flush();
        event.preventDefault();
      }
    };
    window.addEventListener("beforeunload", beforeUnload);
    return () => {
      window.removeEventListener("beforeunload", beforeUnload);
      if (pending.current) void flush();
    };
  }, [flush]);

  const back = async () => {
    await flush();
    void revalidate(`/api/songs/${songId}/scores`);
    router.push(`/app/songs/${songId}?tab=scores`);
  };

  const remove = async () => {
    const ok = await confirm({ title: t("Noten löschen?"), description: t("Diese Noten werden endgültig gelöscht."), confirmLabel: t("Löschen"), tone: "danger" });
    if (!ok) return;
    try {
      pending.current = null;
      await api.delete(`/api/songs/${songId}/scores/${scoreId}`);
      await revalidate(`/api/songs/${songId}/scores`);
      router.push(`/app/songs/${songId}?tab=scores`);
    } catch (err) {
      toast.error(errorMessage(err));
    }
  };

  // A failed background revalidation (offline, server restart) must not hide the editor with unsaved notes.
  if (error && !score) {
    return <EmptyState icon={<FileMusic />} title={t("Noten nicht gefunden")} description={errorMessage(error)} action={<Button onClick={() => router.push(`/app/songs/${songId}`)}>{t("Zum Song")}</Button>} />;
  }
  if (isLoading || !score || !initial) {
    return <div className="space-y-3"><Skeleton className="h-10 w-1/2" /><Skeleton className="h-80" /></div>;
  }

  return (
    <>
    {conflictId !== null || saveState === "conflict" ? (
      <div className="mb-3 flex flex-wrap items-center justify-between gap-2 rounded-xl border border-warning/40 bg-warning-soft px-3.5 py-2.5 text-sm">
        <span>{t("Merge-Konflikt: Automatisches Speichern ist pausiert, deine Eingaben bleiben erhalten.")}</span>
        <span className="flex gap-2">
          {conflictId ? <Button size="sm" onClick={() => router.push(`/app/conflicts/${conflictId}`)}>{t("Konflikt öffnen")}</Button> : null}
          <Button size="sm" variant="primary" onClick={() => void keepMine()}>{t("Meine Version übernehmen")}</Button>
        </span>
      </div>
    ) : null}
    <ScoreEditor
      key={rebased?.key ?? 0}
      title={title ?? score.title}
      initial={rebased?.doc ?? initial}
      saveState={saveState}
      readOnly={readOnly}
      onChange={(doc) => schedule({ doc })}
      onTitleChange={(value) => {
        setTitle(value);
        schedule({ title: value });
      }}
      onBack={() => void back()}
      onDelete={() => void remove()}
    />
    </>
  );
}
