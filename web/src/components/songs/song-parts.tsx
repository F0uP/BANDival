"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { Pencil, Plus, Trash2 } from "lucide-react";
import { api, errorMessage } from "@/lib/client/api";
import { clearDraft, readDraft, writeDraft } from "@/lib/client/drafts";
import { saveDoc, useSaveFeedback } from "@/lib/client/sync";
import { useSongParts } from "@/lib/client/hooks";
import type { SongPart } from "@/lib/client/types";
import { Button } from "@/components/ui/button";
import { Dialog } from "@/components/ui/dialog";
import { Field, Input, Select, Textarea } from "@/components/ui/form";
import { useConfirm, useToast } from "@/components/ui/feedback";
import { ChordSheet } from "@/components/songs/chord-sheet";
import { t } from "@/lib/i18n";

const SUGGESTED = ["Bass", "Keys", "Drums", "Gitarre 2", "Backing Vocals", "Bläser"];

/** Instrument-specific parts of a lead sheet (e.g. bass tab, drum notes, keys voicings). */
export function usePartsSelector(songId: string) {
  const { data, mutate } = useSongParts(songId);
  return { parts: data?.parts ?? [], mutate };
}

export function PartView({ part, transpose, fontSize }: { part: SongPart; transpose: number; fontSize: number }) {
  if (part.kind === "chordpro") return <ChordSheet text={part.content} transpose={transpose} fontSize={fontSize} showChords />;
  return (
    <pre className="overflow-x-auto whitespace-pre font-mono leading-snug" style={{ fontSize: Math.max(11, fontSize - 3) }}>
      {part.content}
    </pre>
  );
}

type PartDraft = { instrument: string; kind: SongPart["kind"]; content: string };

export function PartEditor({ songId, part, open, onClose, onSaved }: { songId: string; part: SongPart | null; open: boolean; onClose: () => void; onSaved: (part: SongPart) => void }) {
  const [initial] = useState<PartDraft>(() => ({ instrument: part?.instrument ?? "", kind: part?.kind ?? "tab", content: part?.content ?? "" }));
  const draftName = `part:${songId}:${part?.id ?? "new"}`;
  const [restored, setRestored] = useState(() => {
    const draft = readDraft<PartDraft>(draftName);
    return draft && draft.content !== initial.content ? draft : null;
  });
  const [instrument, setInstrument] = useState(restored?.instrument ?? initial.instrument);
  const [kind, setKind] = useState<SongPart["kind"]>(restored?.kind ?? initial.kind);
  const [content, setContent] = useState(restored?.content ?? initial.content);
  const dirty = content !== initial.content;
  const savedRef = useRef(false);
  const [saving, setSaving] = useState(false);
  const [baseRevision] = useState(part?.revision ?? null);
  const toast = useToast();
  const feedback = useSaveFeedback();

  useEffect(() => {
    const timer = window.setTimeout(() => {
      if (savedRef.current) return;
      if (dirty) writeDraft<PartDraft>(draftName, { instrument, kind, content });
      else clearDraft(draftName);
    }, 600);
    return () => window.clearTimeout(timer);
  }, [content, dirty, draftName, instrument, kind]);

  // Esc or a click outside must not silently throw away typed text.
  const requestClose = useCallback(() => {
    if (dirty && !window.confirm(t("Ungespeicherte Änderungen verwerfen?"))) return;
    clearDraft(draftName);
    onClose();
  }, [dirty, draftName, onClose]);

  const save = async () => {
    setSaving(true);
    try {
      const result = await saveDoc<{ part: SongPart }>({
        method: "PUT",
        url: `/api/songs/${songId}/parts`,
        body: { instrument: instrument.trim(), kind, content, baseRevision },
        key: `part:${songId}:${instrument.trim().toLowerCase()}`,
        title: t("Stimme {instrument}", { instrument: instrument.trim() }),
      });
      feedback(result);
      savedRef.current = true;
      clearDraft(draftName);
      if (result.data?.part) onSaved(result.data.part);
      onClose();
    } catch (error) {
      toast.error(errorMessage(error));
    } finally {
      setSaving(false);
    }
  };

  return (
    <Dialog open={open} onClose={requestClose} title={part ? t("Stimme: {instrument}", { instrument: part.instrument }) : t("Neue Stimme")} size="lg">
      <form className="space-y-4" onSubmit={(event) => { event.preventDefault(); void save(); }}>
        {restored ? (
          <div className="flex flex-wrap items-center justify-between gap-2 rounded-lg bg-warning-soft px-3 py-2 text-xs">
            <span>{t("Ungespeicherter Entwurf von {0} wiederhergestellt.", { 0: new Date(restored.savedAt).toLocaleString() })}</span>
            <button
              type="button"
              className="font-medium underline-offset-2 hover:underline"
              onClick={() => { setInstrument(initial.instrument); setKind(initial.kind); setContent(initial.content); setRestored(null); clearDraft(draftName); }}
            >
              {t("Entwurf verwerfen")}
            </button>
          </div>
        ) : null}
        <div className="grid gap-3 sm:grid-cols-2">
          <Field label={t("Instrument")}>
            {(id) => (
              <>
                <Input id={id} list={`${id}-list`} value={instrument} onChange={(event) => setInstrument(event.target.value)} disabled={Boolean(part)} required placeholder={t("z. B. Bass")} />
                <datalist id={`${id}-list`}>{SUGGESTED.map((value) => <option key={value} value={value} />)}</datalist>
              </>
            )}
          </Field>
          <Field label={t("Format")}>
            {(id) => (
              <Select id={id} value={kind} onChange={(event) => setKind(event.target.value as SongPart["kind"])}>
                <option value="tab">{t("Tabulatur / Monospace")}</option>
                <option value="chordpro">{t("Akkorde & Text (ChordPro)")}</option>
                <option value="text">{t("Notizen")}</option>
              </Select>
            )}
          </Field>
        </div>
        <Field label={t("Inhalt")} hint={kind === "tab" ? t("Leerzeichen bleiben erhalten – ideal für Tabs und Drum-Patterns.") : kind === "chordpro" ? t("[Am]Akkorde in eckigen Klammern oder „Akkorde über Text“.") : undefined}>
          {(id) => (
            <Textarea
              id={id}
              rows={14}
              value={content}
              onChange={(event) => setContent(event.target.value)}
              className="font-mono text-sm"
              placeholder={kind === "tab" ? t("G|-----------------|\nD|-----------------|\nA|-----3-----5-----|\nE|-0-------0-----3-|") : ""}
            />
          )}
        </Field>
        <div className="flex justify-end gap-2">
          <Button type="button" variant="ghost" onClick={requestClose}>{t("Abbrechen")}</Button>
          <Button type="submit" variant="primary" loading={saving} disabled={!instrument.trim()}>{t("Speichern")}</Button>
        </div>
      </form>
    </Dialog>
  );
}

export function PartActions({ songId, part, onChanged, onCreate }: { songId: string; part: SongPart | null; onChanged: () => void; onCreate: () => void }) {
  const [editing, setEditing] = useState(false);
  const confirm = useConfirm();
  const toast = useToast();
  const remove = async () => {
    if (!part) return;
    const ok = await confirm({ title: t("Stimme „{0}“ löschen?", { 0: part.instrument }), confirmLabel: t("Löschen"), tone: "danger" });
    if (!ok) return;
    try {
      await api.delete(`/api/songs/${songId}/parts/${part.id}`);
      onChanged();
    } catch (error) {
      toast.error(errorMessage(error));
    }
  };
  return (
    <>
      {part ? (
        <>
          <Button size="sm" icon={<Pencil />} onClick={() => setEditing(true)}>{t("Stimme bearbeiten")}</Button>
          <Button size="icon-sm" variant="ghost" aria-label={t("Stimme löschen")} onClick={() => void remove()}><Trash2 /></Button>
          {editing ? <PartEditor key={part.id} songId={songId} part={part} open={editing} onClose={() => setEditing(false)} onSaved={onChanged} /> : null}
        </>
      ) : null}
      <Button size="sm" variant="ghost" icon={<Plus />} onClick={onCreate}>{t("Stimme")}</Button>
    </>
  );
}
