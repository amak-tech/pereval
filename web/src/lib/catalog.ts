import raw from "@/generated/services.json";

/** Каталог сервисов из services.yaml (генерируется src/generate.py). */

export type CatalogService = {
  name: string;
  slug?: string;
  pool: string;
  note?: string;
  domains: string[];
  exclude_domains?: string[];
};
export type CatalogCategory = {
  id: string;
  name: string;
  tier: "free" | "pro";
  pool: string;
  services: CatalogService[];
};
export type PoolInfo = { note: string; fallback: string | null; strict_allowlist: boolean; max_clients?: number | null };
export type RegionInfo = {
  name: string;
  note?: string;
  probe_timeout?: number;
  fail_threshold?: number;
  rise_threshold?: number;
};
export type WorkerInfo = { ip: string; name: string; weight: number; pools: string[]; max_clients?: number | null; region?: string };
export type ProRegionOption = { code: string; name: string; note?: string; pools: string[] };

export type Catalog = {
  /** cert_domains — имена единого wildcard-сертификата инфраструктуры */
  meta: { name: string; origin: string; check_domain?: string; proxy_checks?: Record<string, string>; cert_domains: string[] };
  free: {
    domain: string;
    legacy_domains: string[];
    dns_ip: string;
    doh_url: string;
    dot_host: string;
    primary_max_clients?: number | null;
    node_admin_alerts?: boolean;
    max_clients?: number | null;
    pools: Record<string, PoolInfo>;
    workers: WorkerInfo[];
  };
  pro: {
    domain: string;
    dns_ip: string;
    backup?: { domain: string; dns_ip: string; mirrors: Record<string, string> };
    doh_url_template: string;
    dot_host_template: string;
    node_admin_alerts?: boolean;
    max_clients?: number | null;
    pools: Record<string, PoolInfo>;
    regions?: Record<string, RegionInfo>;
    workers: WorkerInfo[];
  } | null;
  categories: CatalogCategory[];
  disabled: { name: string; note: string; domains: string[] }[];
  passthrough: { note: string; domains: string[] };
  counts: {
    free_categories: number;
    free_services: number;
    free_domains: number;
    pro_categories: number;
    pro_services: number;
    pro_domains: number;
  };
};

export const catalog = raw as unknown as Catalog;

export function proMirrors() {
  const pro = catalog.pro;
  const mirrors = pro?.backup?.mirrors;
  if (!pro || !mirrors) return [];
  return pro.workers.flatMap(worker => {
    const ip = mirrors[worker.name];
    return ip ? [{ ip, name: "mir-" + worker.name, exit: worker }] : [];
  });
}

export function freeCategories(): CatalogCategory[] {
  return catalog.categories.filter((c) => c.tier === "free");
}

export function proCategories(): CatalogCategory[] {
  return catalog.categories.filter((c) => c.tier === "pro");
}

export function categoryById(id: string): CatalogCategory | undefined {
  return catalog.categories.find((c) => c.id === id);
}

export function allCategoryIds(): string[] {
  return catalog.categories.map((c) => c.id);
}

/** Регионы Pro, в которых есть хотя бы один воркер, со списком покрываемых пулов. */
export function availableProRegions(pro: Catalog["pro"] = catalog.pro): ProRegionOption[] {
  if (!pro) return [];
  const regions = pro.regions ?? {};
  const workers = pro.workers ?? [];
  const poolOrder = Object.keys(pro.pools ?? {});
  const out: ProRegionOption[] = [];
  for (const [code, info] of Object.entries(regions)) {
    const poolSet = new Set<string>();
    for (const w of workers) {
      if (w.region === code) {
        for (const p of w.pools) poolSet.add(p);
      }
    }
    if (poolSet.size === 0) continue;
    const pools = [
      ...poolOrder.filter((p) => poolSet.has(p)),
      ...[...poolSet].filter((p) => !poolOrder.includes(p)),
    ];
    out.push({
      code,
      name: info.name,
      ...(info.note ? { note: info.note } : {}),
      pools,
    });
  }
  return out;
}

/** Человекочитаемое имя пула («локация») для UI. */
export function poolLabel(pool: string): string {
  switch (pool) {
    case "ai":
      return "ИИ-пул (постоянный IP)";
    case "media":
      return "Медиа-пул (тяжёлый трафик)";
    case "default":
      return "Общий пул";
    default:
      return pool;
  }
}

export function totalServices(): number {
  return catalog.counts.free_services + catalog.counts.pro_services;
}

export function totalDomains(): number {
  return catalog.counts.free_domains + catalog.counts.pro_domains;
}

/** Человекочитаемый URL-слаг сервиса (совпадает с правилом в src/generate.py). */
export function slugifyServiceName(name: string): string {
  const base = name.split("(", 1)[0]?.trim() || name;
  const s = base
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 48)
    .replace(/-+$/g, "");
  return s || "service";
}

export function serviceSlug(service: Pick<CatalogService, "name" | "slug">): string {
  return service.slug || slugifyServiceName(service.name);
}

/** Извлекает нормализованный хост из поисковой строки (поддерживает вставку полного URL или поддомена). */
export function normalizeSearchHost(raw: string): string {
  let s = raw.trim().toLowerCase();
  if (!s) return "";
  s = s.replace(/^[a-z][a-z0-9+.-]*:\/\//, "");
  const slashIdx = s.indexOf("/");
  if (slashIdx !== -1) s = s.slice(0, slashIdx);
  const qIdx = s.indexOf("?");
  if (qIdx !== -1) s = s.slice(0, qIdx);
  const hashIdx = s.indexOf("#");
  if (hashIdx !== -1) s = s.slice(0, hashIdx);
  const colonIdx = s.indexOf(":");
  if (colonIdx !== -1) s = s.slice(0, colonIdx);
  return s.replace(/^\.+|\.+$/g, "");
}

/** Проверяет совпадение сервиса с поисковым запросом по названию, домену или любому поддомену/URL. */
export function matchesCatalogService(service: CatalogService, rawQuery: string): boolean {
  const needle = rawQuery.trim().toLowerCase();
  if (!needle) return true;
  if (service.name.toLowerCase().includes(needle)) return true;

  const hostNeedle = normalizeSearchHost(rawQuery);
  const hasDot = needle.includes(".");
  return service.domains.some((rawDomain) => {
    const d = rawDomain.toLowerCase();
    if (hostNeedle && (hostNeedle === d || hostNeedle.endsWith(`.${d}`))) {
      return true;
    }
    if (hasDot) {
      return d.includes(needle) || Boolean(hostNeedle && d.includes(hostNeedle));
    }
    return d.split(".").some((label) => label.startsWith(needle));
  });
}

/** Фильтрует список категорий по поисковому запросу и (опционально) выбранному id категории. */
export function filterCatalogCategories(
  categories: CatalogCategory[],
  rawQuery: string,
  categoryId = "all",
): CatalogCategory[] {
  const hasQuery = rawQuery.trim().length > 0;
  return categories
    .filter((c) => categoryId === "all" || c.id === categoryId)
    .map((c) => ({
      ...c,
      services: hasQuery ? c.services.filter((s) => matchesCatalogService(s, rawQuery)) : c.services,
    }))
    .filter((c) => c.services.length > 0);
}
