import Link from "next/link";
import type { Metadata } from "next";
import { DiagnosticsClient } from "@/components/check/DiagnosticsClient";
import { SITE } from "@/content/site";
import { pageOpenGraph } from "@/lib/metadata";

const DESCRIPTION = `Автоматическая диагностика DNS ${SITE.name}: проверяет ответы DNS и маршруты прокси, помогает сравнить сети и подготовить отчёт для поддержки.`;

export const metadata: Metadata = {
  title: "Диагностика DNS и доступа",
  description: DESCRIPTION,
  alternates: { canonical: "/check" },
  openGraph: pageOpenGraph({
    url: "/check",
    title: `Диагностика DNS и доступа — ${SITE.name}`,
    description: DESCRIPTION,
  }),
};

export default function CheckPage() {
  return (
    <div className="wrap py-10 sm:py-14">
      <p className="eyebrow m-0 mb-2">Диагностика · DNS и прокси</p>
      <h1 className="m-0 text-[clamp(26px,5vw,38px)] font-semibold tracking-tight">
        Почему не открывается сервис?
      </h1>
      <p className="mt-3 max-w-[74ch] text-[16px] leading-relaxed text-mute">
        Проверьте, работает ли DNS {SITE.name} в браузере, через какие прокси идут запросы и отвечают ли контрольные сервисы. Ниже можно узнать, какой узел обслуживает конкретный сайт.
      </p>

      <Link href="/docs/diagnostics#results">Как читать результаты диагностики</Link>
      <div className="mt-8">
        <DiagnosticsClient />
      </div>
    </div>
  );
}
