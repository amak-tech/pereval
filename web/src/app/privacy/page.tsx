import type { Metadata } from "next";
import { LegalDocument } from "@/components/legal/LegalDocument";
import { privacyIntro, privacySections } from "@/content/legal";
import { SITE, formatRuDate } from "@/content/site";
import { pageOpenGraph } from "@/lib/metadata";

const DESCRIPTION = `Политика конфиденциальности ${SITE.name}: какие технические данные обрабатывает DNS-прокси, что хранится для подписки Pro, платежи через платёжный сервис и cookie сайта.`;

export const metadata: Metadata = {
  title: "Политика конфиденциальности",
  description: DESCRIPTION,
  alternates: { canonical: "/privacy" },
  openGraph: pageOpenGraph({ url: "/privacy", type: "article", title: `Политика конфиденциальности — ${SITE.name}`, description: DESCRIPTION }),
};

export default function PrivacyPage() {
  return (
    <LegalDocument
      title="Политика конфиденциальности"
      lead={
        <>
          Редакция от {formatRuDate(SITE.privacyUpdated)}. В Политике описано, какие данные мы обрабатываем при работе сервиса «{SITE.name}»,
          сайта <code>{SITE.origin}</code> и личного кабинета и как долго их храним.
        </>
      }
      intro={privacyIntro()}
      sections={privacySections()}
    />
  );
}
