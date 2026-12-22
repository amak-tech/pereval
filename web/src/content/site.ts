import { catalog } from "@/lib/catalog";

/** Общие константы сайта (название, домены, ссылки). Источник правды — services.yaml и config/*.yaml → services.json. */
export const SITE = {
  name: catalog.meta.name,
  origin: catalog.meta.origin,
  description:
    "Бесплатный Smart DNS без VPN: ChatGPT, Claude, Gemini, Cursor, JetBrains и ещё десятки сервисов открываются напрямую, а российские сайты и банки работают как обычно. Pro — Notion, Miro, Coda, Adobe, Autodesk, Spotify, умный дом, игры и быстрые серверы.",
  free: catalog.free,
  pro: catalog.pro,
  counts: catalog.counts,
  telegram: "https://t.me/pereval_dns",
  github: "https://github.com/amak-tech/pereval",
  githubIssues: "https://github.com/amak-tech/pereval/issues",
  donateUrl: "https://app.lava.top/antonliashenka?tabId=donate",
  portbuddy: "https://portbuddy.dev/?utm_source=pereval&utm_medium=referral&utm_campaign=portbuddy",
  supportEmail: "support@pereval.top",
  /** Уведомления о нарушениях принимает команда Port Buddy — отдельный ящик, не связанный со старым доменом сайта. */
  abuseEmail: "abuse@portbuddy.dev",
  /** Профиль Apple (DNS-over-HTTPS) для бесплатной версии — маршрут src/app/dns.mobileconfig. */
  appleProfilePath: "/dns.mobileconfig",
  /** Даты редакций правовых документов (ISO). */
  termsUpdated: "2026-11-26",
  privacyUpdated: "2026-12-22",
} as const;

export const NAV = [
  { href: "/", label: "Free" },
  { href: "/pro", label: "Pro" },
  { href: "/dedicated", label: "Dedicated" },
  { href: "/docs", label: "Документация" },
  { href: "/check", label: "Диагностика" },
  { href: "/blog", label: "Блог" },
  { href: "/stats", label: "Статистика" },
] as const;

/** Формат даты по-русски для «Редакция от …». */
export function formatRuDate(iso: string): string {
  const [y, m, d] = iso.split("-").map(Number);
  if (!y || !m || !d) return iso;
  return new Intl.DateTimeFormat("ru-RU", { day: "numeric", month: "long", year: "numeric" }).format(new Date(Date.UTC(y, m - 1, d)));
}
