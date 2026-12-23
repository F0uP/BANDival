import type { Metadata } from "next";
import { ContactsView } from "@/components/contacts/contacts-view";
import { getT } from "@/lib/i18n/server";

export async function generateMetadata(): Promise<Metadata> {
  const t = await getT();
  return { title: t("Adressbuch") };
}

export default function ContactsPage() {
  return <ContactsView />;
}
