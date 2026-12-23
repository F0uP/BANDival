"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { FileUp, Sparkles } from "lucide-react";
import { api, errorMessage } from "@/lib/client/api";
import { clearDraft, readDraft, writeDraft } from "@/lib/client/drafts";
import { saveDoc, useSaveFeedback } from "@/lib/client/sync";
import type { SongDetail } from "@/lib/client/types";
import { useAiStatus } from "@/lib/client/hooks";
import { useSession } from "@/components/providers/session";
import { Button } from "@/components/ui/button";
import { Dialog } from "@/components/ui/dialog";
import { Textarea } from "@/components/ui/form";
import { Segmented } from "@/components/ui/navigation";
import { useToast } from "@/components/ui/feedback";
import { ChordSheet, LyricsText } from "@/components/songs/chord-sheet";
import { t } from "@/lib/i18n";

const EXAMPLE = `{title: Mein Song}
{key: Am}

{start_of_verse: Strophe 1}
[Am]Hier steht der [F]Text mit [C]Akkorden
[G]direkt über den [Am]Silben
{end_of_verse}

{start_of_chorus}
[F]Refrain [G]hier [Am]
{end_of_chorus}

{comment: Gitarrensolo – 8 Takte}`;

type Draft = { chords: string; lyrics: string; base: string | null };

const draftName = (songId: string) => `leadsheet:${songId}`;

function EditorBody({ song, onClose, onSaved, onDirtyChange }: {
  song: SongDetail;
  onClose: (force?: boolean) => void;
  onSaved: () => void;
  onDirtyChange: (dirty: boolean) => void;
}) {
  const initialChords = song.chordProText ?? "";
  const initialLyrics = song.lyricsRevisions[0]?.lyricsMarkdown ?? "";
  // Unsaved text survives closing the tab or a crash: drafts are kept locally until saved or discarded.
  const [restored] = useState(() => {
    const draft = readDraft<Draft>(draftName(song.id));
    return draft && (draft.chords !== initialChords || draft.lyrics !== initialLyrics) ? draft : null;
  });
  const [chords, setChords] = useState(restored?.chords ?? initialChords);
  const [lyrics, setLyrics] = useState(restored?.lyrics ?? initialLyrics);
  const dirty = chords !== initialChords || lyrics !== initialLyrics;
  const [field, setField] = useState<"chords" | "lyrics">(song.chordProText || !song.lyricsRevisions[0] ? "chords" : "lyrics");
  const [mobileView, setMobileView] = useState<"edit" | "preview">("edit");
  const [saving, setSaving] = useState(false);
  const [converting, setConverting] = useState(false);
  const ai = useAiStatus();
  const { bandId } = useSession();

  /** "Chords over lyrics" (or messy text) → clean ChordPro via the configured AI provider. */
  const convert = async () => {
    if (!bandId || !chords.trim()) return;
    setConverting(true);
    try {
      const result = await api.post<{ chordPro: string }>("/api/ai/assist", { task: "chordpro", bandId, text: chords });
      if (result.chordPro) setChords(result.chordPro);
    } catch (error) {
      toast.error(errorMessage(error));
    } finally {
      setConverting(false);
    }
  };
  const fileRef = useRef<HTMLInputElement>(null);
  const toast = useToast();
  const feedback = useSaveFeedback();
  // Base for the git-like merge: edits of others in other sections are combined with yours.
  const [baseRevision] = useState(song.revision ?? null);

  useEffect(() => {
    onDirtyChange(dirty);
    const timer = window.setTimeout(() => {
      if (dirty) writeDraft<Draft>(draftName(song.id), { chords, lyrics, base: song.updatedAt });
      else clearDraft(draftName(song.id));
    }, 600);
    return () => window.clearTimeout(timer);
  }, [chords, lyrics, dirty, song.id, song.updatedAt, onDirtyChange]);

  const save = useCallback(async () => {
    if (!dirty) {
      onClose(true);
      return;
    }
    setSaving(true);
    try {
      // Only fields that were really edited – the song text is stored outside of the merge, sending it unchanged
      // would overwrite a text someone else saved in the meantime.
      const body: Record<string, unknown> = { baseRevision };
      if (chords !== initialChords) body.chordProText = chords.trim() || null;
      if (lyrics !== initialLyrics) body.lyricsMarkdown = lyrics.trim() || null;
      const result = await saveDoc({ url: `/api/songs/${song.id}`, body, key: `song:${song.id}`, title: song.title });
      feedback(result, t("Lead Sheet gespeichert."));
      clearDraft(draftName(song.id));
      onDirtyChange(false);
      onSaved();
      onClose(true);
    } catch (error) {
      toast.error(errorMessage(error));
    } finally {
      setSaving(false);
    }
  }, [baseRevision, chords, dirty, feedback, initialChords, initialLyrics, lyrics, onClose, onDirtyChange, onSaved, song.id, song.title, toast]);

  // Ctrl/Cmd+S saves.
  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === "s") {
        event.preventDefault();
        void save();
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [save]);

  const value = field === "chords" ? chords : lyrics;
  const setValue = field === "chords" ? setChords : setLyrics;

  return (
    <>
      {restored ? (
        <div className="flex flex-wrap items-center justify-between gap-2 border-b border-border bg-warning-soft px-5 py-2 text-xs sm:px-6">
          <span>{t("Ungespeicherter Entwurf von {0} wiederhergestellt.", { 0: new Date(restored.savedAt).toLocaleString() })}</span>
          <button
            type="button"
            className="font-medium underline-offset-2 hover:underline"
            onClick={() => { setChords(initialChords); setLyrics(initialLyrics); clearDraft(draftName(song.id)); }}
          >
            {t("Entwurf verwerfen")}
          </button>
        </div>
      ) : null}
      <div className="flex flex-wrap items-center justify-between gap-2 border-b border-border px-5 py-3 sm:px-6">
        <Segmented
          size="sm"
          value={field}
          onChange={setField}
          items={[{ value: "chords", label: t("Akkorde (ChordPro)") }, { value: "lyrics", label: t("Nur Text") }]}
        />
        <div className="flex items-center gap-2">
          <Segmented
            size="sm"
            className="lg:hidden"
            value={mobileView}
            onChange={setMobileView}
            items={[{ value: "edit", label: t("Bearbeiten") }, { value: "preview", label: t("Vorschau") }]}
          />
          {ai.data?.enabled && field === "chords" && chords.trim() ? (
            <Button size="sm" variant="ghost" icon={<Sparkles />} loading={converting} onClick={() => void convert()} title={t(`Mit KI in ChordPro umwandeln (${ai.data.provider})`)}>
              <span className="hidden sm:inline">{t("In ChordPro umwandeln")}</span>
            </Button>
          ) : null}
          <Button size="sm" variant="ghost" icon={<FileUp />} onClick={() => fileRef.current?.click()}>
            <span className="hidden sm:inline">{t("Datei laden")}</span>
          </Button>
          <input
            ref={fileRef}
            type="file"
            accept=".cho,.crd,.chopro,.chordpro,.pro,.txt,text/plain"
            className="hidden"
            onChange={async (event) => {
              const file = event.target.files?.[0];
              if (file) setValue(await file.text());
              event.target.value = "";
            }}
          />
        </div>
      </div>

      <div className="grid min-h-0 flex-1 lg:grid-cols-2">
        <div className={mobileView === "preview" ? "hidden lg:flex lg:flex-col" : "flex flex-col"}>
          <Textarea
            value={value}
            onChange={(event) => setValue(event.target.value)}
            placeholder={field === "chords" ? EXAMPLE : t("Songtext ohne Akkorde …")}
            className="min-h-[50dvh] flex-1 rounded-none border-0 border-b border-border font-mono text-[13px] shadow-none focus:ring-0 lg:border-b-0 lg:border-r"
            spellCheck={field === "lyrics"}
          />
        </div>
        <div className={mobileView === "edit" ? "hidden overflow-y-auto p-5 lg:block" : "overflow-y-auto p-5"}>
          {value.trim() ? (
            field === "chords" ? <ChordSheet text={value} /> : <LyricsText text={value} />
          ) : (
            <p className="text-sm text-muted">{t("Die Vorschau erscheint hier.")}</p>
          )}
        </div>
      </div>

      <div className="flex flex-col gap-3 border-t border-border px-5 py-3 pb-[max(0.75rem,env(safe-area-inset-bottom))] sm:flex-row sm:items-center sm:justify-between sm:px-6">
        <p className="text-xs text-muted">
          {t("Akkorde in eckige Klammern:")} <code className="rounded bg-surface-2 px-1">{t("[Am]Text")}</code> {t("· Abschnitte mit")} <code className="rounded bg-surface-2 px-1">{"{start_of_chorus}"}</code> {t("· „Akkorde über Text“ wird auch erkannt.")}
        </p>
        <div className="flex gap-2">
          <Button onClick={() => onClose()}>{t("Abbrechen")}</Button>
          <Button variant="primary" loading={saving} onClick={() => void save()}>{t("Speichern")}</Button>
        </div>
      </div>
    </>
  );
}

export function LeadSheetEditor({ song, open, onClose, onSaved }: { song: SongDetail; open: boolean; onClose: () => void; onSaved: () => void }) {
  const dirtyRef = useRef(false);
  const onDirtyChange = useCallback((dirty: boolean) => { dirtyRef.current = dirty; }, []);
  // Esc, clicking outside or "Abbrechen" must not silently throw away typed text.
  const requestClose = useCallback((force?: boolean) => {
    if (!force && dirtyRef.current && !window.confirm(t("Ungespeicherte Änderungen verwerfen?"))) return;
    if (!force && dirtyRef.current) clearDraft(draftName(song.id));
    dirtyRef.current = false;
    onClose();
  }, [onClose, song.id]);
  return (
    <Dialog open={open} onClose={() => requestClose()} bare size="xl" className="sm:h-[85dvh]">
      <div className="flex items-center justify-between px-5 pb-1 pt-4 sm:px-6">
        <div>
          <h2 className="text-lg font-semibold tracking-tight">{t("Lead Sheet bearbeiten")}</h2>
          <p className="text-sm text-muted">{song.title}</p>
        </div>
      </div>
      {/* Keyed by song only: a background revalidation (someone else saved) must not wipe what is being typed. */}
      {open ? <EditorBody key={song.id} song={song} onClose={requestClose} onSaved={onSaved} onDirtyChange={onDirtyChange} /> : null}
    </Dialog>
  );
}
