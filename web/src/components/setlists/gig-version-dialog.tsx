"use client";

import { useState } from "react";
import { errorMessage } from "@/lib/client/api";
import { semitonesBetween } from "@/lib/client/music";
import { saveDoc, useSaveFeedback } from "@/lib/client/sync";
import type { Setlist, SetlistItem } from "@/lib/client/types";
import { durationToInput, parseDuration } from "@/components/songs/song-form";
import { Button } from "@/components/ui/button";
import { Dialog } from "@/components/ui/dialog";
import { Field, Input } from "@/components/ui/form";
import { useToast } from "@/components/ui/feedback";
import { t } from "@/lib/i18n";

/** Key, tempo and duration of a song for THIS setlist, plus section and break. The song itself stays unchanged. */
export function GigVersionDialog({ setlist, item, onClose, onSaved }: { setlist: Setlist; item: SetlistItem | null; onClose: () => void; onSaved: () => void }) {
  return (
    <Dialog open={item !== null} onClose={onClose} title={item?.song.title} description={t("Nur für diese Setlist – der Song selbst bleibt unverändert.")}>
      {item ? <GigVersionForm key={item.id} setlist={setlist} item={item} onClose={onClose} onSaved={onSaved} /> : null}
    </Dialog>
  );
}

function GigVersionForm({ setlist, item, onClose, onSaved }: { setlist: Setlist; item: SetlistItem; onClose: () => void; onSaved: () => void }) {
  const [key, setKey] = useState(item.customKeySignature ?? "");
  const [bpm, setBpm] = useState(item.customTempoBpm ? String(Number(item.customTempoBpm)) : "");
  const [duration, setDuration] = useState(durationToInput(item.customDurationSeconds));
  const [section, setSection] = useState(item.sectionLabel ?? "");
  const [pause, setPause] = useState(item.breakAfterMinutes ? String(item.breakAfterMinutes) : "");
  const [saving, setSaving] = useState(false);
  const toast = useToast();
  const feedback = useSaveFeedback();
  const shift = semitonesBetween(item.song.keySignature, key);
  const listId = `sections-${item.id}`;

  const save = async () => {
    const tempo = bpm.trim() ? Number(bpm.replace(",", ".")) : null;
    if (tempo !== null && !(tempo >= 20 && tempo <= 400)) {
      toast.error(t("Das Tempo muss zwischen 20 und 400 BPM liegen."));
      return;
    }
    setSaving(true);
    try {
      feedback(await saveDoc({
        url: `/api/setlists/${setlist.id}/items/${item.id}`,
        body: {
          customKeySignature: key.trim() || null,
          customTempoBpm: tempo,
          customDurationSeconds: parseDuration(duration),
          sectionLabel: section.trim() || null,
          breakAfterMinutes: Math.min(240, Math.max(0, Math.round(Number(pause) || 0))) || null,
          baseRevision: setlist.revision ?? null,
        },
        key: `setlist:${setlist.id}`,
        title: setlist.name,
      }), t("Gespeichert."));
      onSaved();
      onClose();
    } catch (error) {
      toast.error(errorMessage(error));
    } finally {
      setSaving(false);
    }
  };

  return (
    <form className="space-y-4" onSubmit={(event) => { event.preventDefault(); void save(); }}>
      <div className="grid grid-cols-3 gap-3">
        <Field label={t("Tonart")} hint={shift ? t("{0} Halbtöne gegenüber dem Original", { 0: shift > 0 ? `+${shift}` : shift }) : undefined}>{(id) => <Input id={id} value={key} maxLength={20} onChange={(event) => setKey(event.target.value)} placeholder={item.song.keySignature ?? "–"} />}</Field>
        <Field label={t("Tempo")}>{(id) => <Input id={id} inputMode="decimal" value={bpm} onChange={(event) => setBpm(event.target.value)} placeholder={Number(item.song.tempoBpm) ? String(Number(item.song.tempoBpm)) : "–"} />}</Field>
        <Field label={t("Dauer")}>{(id) => <Input id={id} value={duration} onChange={(event) => setDuration(event.target.value)} placeholder={durationToInput(item.song.durationSeconds) || "3:45"} />}</Field>
      </div>
      <div className="grid grid-cols-[1fr_8rem] gap-3">
        <Field label={t("Abschnitt beginnt hier")} optional>{(id) => <Input id={id} list={listId} value={section} maxLength={60} onChange={(event) => setSection(event.target.value)} placeholder={t("z. B. Set 2, Zugabe")} />}</Field>
        <Field label={t("Pause danach (Min.)")}>{(id) => <Input id={id} type="number" min={0} max={240} value={pause} onChange={(event) => setPause(event.target.value)} placeholder="0" />}</Field>
        <datalist id={listId}>{["Set 1", "Set 2", "Set 3", t("Zugabe")].map((value) => <option key={value} value={value} />)}</datalist>
      </div>
      <p className="text-xs text-muted">{t("Der Live-Modus transponiert die Akkorde automatisch und startet den Click im Gig-Tempo.")}</p>
      <div className="flex justify-end gap-2">
        <Button onClick={onClose}>{t("Abbrechen")}</Button>
        <Button type="submit" variant="primary" loading={saving}>{t("Speichern")}</Button>
      </div>
    </form>
  );
}
