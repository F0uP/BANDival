import type { Metadata } from "next";
import { TrashView } from "@/components/trash/trash-view";
import { getT } from "@/lib/i18n/server";

export async function generateMetadata(): Promise<Metadata> {
  const t = await getT();
  return { title: t("Papierkorb") };
}

export default function TrashPage() {
  return <TrashView />;
}
