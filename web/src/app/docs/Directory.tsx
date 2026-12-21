"use client";

import { useState } from "react";
import Link from "next/link";
import { ArrowUpRight, Search } from "lucide-react";

export type Entry = {
  group: string;
  href: string;
  title: string;
  detail: string;
  topics: { id: string; title: string; text: string }[];
};

function normalize(value: string) {
  return value.toLowerCase().replaceAll("ё", "е").replace(/[-‑–]/g, "");
}

export function Directory({ entries }: { entries: Entry[] }) {
  const [query, setQuery] = useState("");
  const tokens = normalize(query.trim()).split(/\s+/);
  const terms = tokens.filter(t => !["на", "в", "не", "как", "работает", "настроить", "настройка"].includes(t));
  const words = terms.length ? terms : tokens;
  const matches = (value: string) => words.every(word => normalize(value).includes(word));
  const results = entries.flatMap(entry => {
    if (matches(entry.title)) return [entry];
    const heading = entry.topics.find(t => matches(t.title));
    if (heading) return [{ ...entry, href: entry.href + "#" + heading.id, detail: heading.title }];
    if (matches(entry.title + " " + entry.detail)) return [entry];
    const topic = entry.topics.find(t => matches(entry.title + " " + t.title + " " + t.text));
    return topic ? [{ ...entry, href: entry.href + "#" + topic.id, detail: topic.title }] : [];
  });
  return (
    <>
      <div className="relative max-w-2xl">
        <Search className="absolute left-4 top-4 size-5 text-mute" aria-hidden />
        <input type="search" aria-label="Поиск по документации" value={query} onChange={e => setQuery(e.target.value)}
          placeholder="Поиск по документации"
          className="w-full rounded-xl border border-line-strong bg-panel py-3.5 pl-12 pr-3 text-base shadow-sm focus:outline-accent" />
      </div>
      <p className="mt-2 text-sm text-mute" role="status">
        {query.trim() && (results.length ? `Найдено материалов — ${results.length}` : "Совпадений нет. Попробуйте одно слово или откройте диагностику.")}
      </p>
      {!query.trim() && (
        <nav aria-label="Разделы документации" className="mt-4 flex flex-wrap gap-x-5 gap-y-2 text-sm">
          <a href="#devices">Выбрать устройство</a>
          <a href="#issues">Решение проблем</a>
          <Link href="/docs/diagnostics#support">Написать в поддержку</Link>
        </nav>
      )}
      {Array.from(new Set(results.map(e => e.group))).map(group => (
        <section key={group} id={group === "Инструкции для устройств" ? "devices" : group === "Решение проблем" ? "issues" : "connect"} className="mt-9 scroll-mt-24">
          <h2 className="mb-4 text-2xl font-semibold tracking-tight">{group}</h2>
          <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-3">
            {results.filter(e => e.group === group).map(entry => (
              <Link key={entry.href} href={entry.href} className="group rounded-2xl border border-line bg-panel p-5 text-ink no-underline transition-colors hover:border-accent">
                <span className="flex items-start justify-between gap-3 font-semibold group-hover:text-accent">
                  {entry.title}<ArrowUpRight className="mt-1 size-4 shrink-0 text-accent" aria-hidden />
                </span>
                <span className="mt-2 block text-sm leading-relaxed text-mute">{entry.detail}</span>
              </Link>
            ))}
          </div>
        </section>
      ))}
    </>
  );
}
