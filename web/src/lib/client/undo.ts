"use client";

import { useCallback } from "react";
import { api, errorMessage } from "@/lib/client/api";
import { useRevalidate } from "@/lib/client/mutations";
import { useToast } from "@/components/ui/feedback";
import { t } from "@/lib/i18n";

/** Toast after deleting something, with "Rückgängig" (restores the entry from the trash). */
export function useUndoToast() {
  const toast = useToast();
  const revalidate = useRevalidate();
  return useCallback((message: string, bandId: string | null | undefined, trashId: string | undefined) => {
    if (!bandId || !trashId) {
      toast.success(message);
      return;
    }
    toast.success(message, {
      label: t("Rückgängig"),
      onClick: () => {
        api.post(`/api/bands/${bandId}/trash/${trashId}`)
          .then(() => revalidate("/api/"))
          .then(() => toast.success(t("Wiederhergestellt.")))
          .catch((error) => toast.error(errorMessage(error)));
      },
    });
  }, [revalidate, toast]);
}
