import { catalog } from "@/lib/catalog";
import { proPrediction, type BeaconResult, type CheckContextResponse } from "@/lib/diagnostics";

type Tier = "free" | "pro" | "dedicated";
export type PoolProbes = Record<string, BeaconResult>;

export type ProxyRoute = {
  tier: Tier;
  pool: string;
  categories: string[];
  observed?: string;
  expected?: string | null;
  backup?: boolean;
  mirror?: { name: string; ip: string };
};

export function nodeLabel(tier: Tier, ip: string): string {
  if (tier === "dedicated") return ip;
  const name = tier === "free" && ip === catalog.free.dns_ip
    ? "Primary"
    : catalog[tier]?.workers.find(worker => worker.ip === ip)?.name;
  return name ? `${name} · ${ip}` : ip;
}

export function proxyRoutes(
  ctx: CheckContextResponse | null,
  beacon: BeaconResult,
  probes: PoolProbes,
): ProxyRoute[] {
  const active = beacon.state === "ok" ? beacon.tier : "none";
  const tiers = new Set<Tier>();
  if (active !== "none") tiers.add(active);
  for (const probe of Object.values(probes)) {
    if (probe.state === "ok" && probe.nodeIp && (probe.tier === "free" || probe.tier === "pro")) {
      tiers.add(probe.tier);
    }
  }
  // При недоступном маячке показываем возможные маршруты, не угадывая активный DNS.
  if (!tiers.size) {
    if (ctx?.dedicated) tiers.add("dedicated");
    else {
      tiers.add("free");
      if (ctx?.account?.mode === "proxy") tiers.add("pro");
    }
  }
  if (tiers.has("dedicated")) {
    return [{
      tier: "dedicated", pool: "dedicated", categories: [],
      observed: beacon.state === "ok" ? beacon.nodeIp : undefined,
      expected: ctx?.dedicated?.dnsIp,
    }];
  }

  const rows: ProxyRoute[] = [];
  for (const tier of ["free", "pro"] as const) {
    const cluster = catalog[tier];
    if (!cluster || !tiers.has(tier)) continue;
    const disabled = tier === "pro" ? ctx?.account?.disabledCategories : [];
    for (const pool of Object.keys(cluster.pools)) {
      const categories = catalog.categories.flatMap(c => {
        if ((tier === "free" && c.tier === "pro") || disabled?.includes(c.id)) return [];
        const services = c.services.filter(s => (s.pool || c.pool || "default") === pool);
        if (!services.length) return [];
        return [services.length === 1 ? services[0]!.name : c.name];
      });
      if (!categories.length) continue;
      const probe = probes[pool];
      rows.push({
        tier, pool, categories,
        observed: probe?.state === "ok" && probe.tier === tier ? probe.nodeIp : undefined,
        ...(tier === "free" ? { expected: ctx?.free.routes?.[pool] } : proPrediction(ctx?.account, beacon, pool)),
      });
    }
  }
  return rows;
}
