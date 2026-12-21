import type { Metadata } from "next";
import Link from "next/link";
import { Activity, ArrowRight } from "lucide-react";
import { JsonLd } from "@/components/JsonLd";
import { articles } from "@/content/docs";
import { allDeviceGuides } from "@/content/pseo-devices";
import { SITE } from "@/content/site";
import { pageOpenGraph } from "@/lib/metadata";
import { Directory, type Entry } from "./Directory";

const title = "Документация Перевала — настройка DNS и решение проблем";
const description = "Выберите устройство, настройте Smart DNS Free, Pro или Dedicated и найдите решение по симптому или коду ошибки. Профили Apple, DoT, DoH, IP и DDNS.";

export const metadata: Metadata = {
  title: { absolute: title }, description, alternates: { canonical: "/docs" },
  openGraph: pageOpenGraph({ title, description, url: "/docs" }),
};

export default function Docs() {
  const entries: Entry[] = [
    ...articles.map(a => ({
      group: a.group, href: "/docs/" + a.slug, title: a.title, detail: a.description,
      topics: a.chapters.map(c => ({ id: c.id, title: c.title, text: c.steps.join(" ") })),
    })),
    ...allDeviceGuides().map(g => ({
      group: "Инструкции для устройств", href: "/setup/" + g.slug, title: g.shortName, detail: g.protocolBadge,
      topics: [
        { id: "steps", title: g.h1, text: [g.name, g.summary, ...g.howToSteps.map(s => s.text)].join(" ") },
        ...g.troubleshooting.map(t => ({ id: "troubleshooting", title: t.symptom, text: t.fix })),
      ],
    })),
  ];
  return (
    <div className="wrap py-10 sm:py-14">
      <p className="eyebrow">Справочный центр · {SITE.name}</p>
      <h1 className="mt-2 text-4xl font-semibold tracking-tight sm:text-5xl">Документация</h1>
      <p className="mt-4 max-w-2xl text-lg text-mute">Выберите устройство для настройки DNS или найдите решение по тексту ошибки.</p>
      <div className="my-6 flex flex-wrap gap-3">
        <Link className="btn-primary" href="/docs/start">Настроить DNS <ArrowRight size={17} aria-hidden /></Link>
        <Link className="btn-secondary" href="/check"><Activity size={17} aria-hidden /> Проверить подключение</Link>
      </div>
      <Directory entries={entries} />
      <p className="mt-8 text-mute">Нужна помощь? <Link href="/docs/diagnostics#support">Как отправить отчёт в поддержку</Link></p>
      <JsonLd data={{
        "@context": "https://schema.org", "@type": "CollectionPage", name: title, description,
        url: SITE.origin + "/docs", inLanguage: "ru",
        mainEntity: { "@type": "ItemList", itemListElement: entries.map((e, i) => ({
          "@type": "ListItem", position: i + 1, name: e.title, url: SITE.origin + e.href,
        })) },
      }} />
    </div>
  );
}
