import type { BlockWatchTarget, GlobalpingMeasurementResponse, RuProbeOptions, RuProbeSummary } from "./blockwatch";

export const INTERVAL_MS = 30 * 60_000;
export const pairs = [
  [{ asn: 12389, city: "Ilanskiy", label: "Иланский", isp: "Ростелеком" },
   { asn: 8359, city: "Novosibirsk", label: "Новосибирск", isp: "МТС" }],
  [{ asn: 12389, city: "Kostroma", label: "Кострома", isp: "Ростелеком" },
   { asn: 3216, city: "Kaliningrad", label: "Калининград", isp: "Билайн" }],
  [{ asn: 12389, city: "Yoshkar-Ola", label: "Йошкар-Ола", isp: "Ростелеком" },
   { asn: 8359, city: "Tyumen", label: "Тюмень", isp: "МТС" }],
  [{ asn: 8359, city: "Rostov-on-Don", label: "Ростов-на-Дону", isp: "МТС" },
   { asn: 3216, city: "Novosibirsk", label: "Новосибирск", isp: "Билайн" }],
] as const;
const backups = [
  { asn: 51570, city: "Saint Petersburg", label: "Санкт-Петербург", isp: "Дом.ру" },
  { asn: 41733, city: "Saint Petersburg", label: "Санкт-Петербург", isp: "Дом.ру" },
] as const;
export type MonitorPoint = typeof pairs[number][number] | typeof backups[number];
export const monitorPoints: readonly MonitorPoint[] = [...pairs.flat(), ...backups];

export async function availablePoints(base: string, opts: RuProbeOptions): Promise<Set<MonitorPoint> | null> {
  try {
    const response = await (opts.fetcher ?? fetch)(base + "/probes", {
      cache: "no-store", signal: AbortSignal.timeout(6000),
    });
    if (!response.ok) return null;
    const probes = await response.json();
    if (!Array.isArray(probes) || !probes.length) return null;
    const locations = new Set(probes.filter(p => p.location?.country === "RU")
      .map(p => p.location.asn + "/" + String(p.location.city).trim().toLowerCase()));
    return new Set(monitorPoints.filter(p => locations.has(p.asn + "/" + p.city.toLowerCase())));
  } catch { return null; }
}

export const pointLabel = (p: MonitorPoint) => p.label + " (" + p.isp + " · AS" + p.asn + ")";

export function pinnedResults(raw: GlobalpingMeasurementResponse, points: readonly MonitorPoint[],
  parse: (raw: GlobalpingMeasurementResponse, total: number) => RuProbeSummary): RuProbeSummary {
  // A probe can disappear or be substituted. Match both dimensions, including
  // on reused measurements. Do not silently lower the denominator.
  const nodes = points.map(p => {
    const matches = raw.results?.filter(({ probe }) => probe?.country === "RU" && probe.asn === p.asn &&
      probe.city?.trim().toLowerCase() === p.city.toLowerCase());
    const result = matches?.length === 1 ? parse({ results: matches }, 1).nodes[0] : undefined;
    return {
      ...(result ?? { ok: null, latencyMs: null, stage: "probe" as const, error: "Нет данных выбранной точки" }),
      node: pointLabel(p), asn: p.asn, city: p.city,
    };
  });
  return { requestId: raw.id ?? null, nodes, error: null, total: points.length,
    ok: nodes.filter(n => n.ok).length, responded: nodes.filter(n => n.ok !== null).length };
}

export type Limits = { limit: number; remaining: number; reset: number };
export async function readLimits(base: string, opts: RuProbeOptions): Promise<Limits | null> {
  const token = opts.token?.trim();
  try {
    const response = await (opts.fetcher ?? fetch)(base + "/limits", {
      cache: "no-store", signal: AbortSignal.timeout(5000),
      headers: token ? { Authorization: "Bearer " + token } : {},
    });
    if (response.status === 429) return { limit: 0, remaining: 0, reset: 0 };
    if (!response.ok) return null;
    const value = (await response.json()).rateLimit.measurements.create;
    const { limit, remaining, reset } = value;
    if ([limit, remaining, reset].every(n => Number.isSafeInteger(n) && n >= 0))
      return { limit, remaining, reset };
  } catch { /* No retry allowance if the provider cannot report the balance. */ }
  return null;
}

export type QuotaReport = {
  limits: Limits | null; baseline: number; budget: number; requested: number; skipped: number; throttled: boolean;
};

export function planRound(targets: BlockWatchTarget[], now: Date, limits: Limits | null,
  available: Set<MonitorPoint> | null = null) {
  const slot = Math.floor(now.getTime() / INTERVAL_MS);
  const cost = (target: BlockWatchTarget) => target.kind === "dns" ? 6 : 2;
  const baseline = targets.reduce((n, target) => n + cost(target), 0);
  // A fresh quota returns reset=0 until the first measurement. Share the
  // available allowance with the next run and cap retries at half a round.
  const runs = !limits?.reset || limits.reset > INTERVAL_MS / 1000 ? 2 : 1;
  const budget = limits ? Math.min(Math.floor(baseline * 1.5), Math.floor(limits.remaining / runs)) : baseline;
  const report: QuotaReport = { limits, baseline, budget, requested: 0, skipped: 0, throttled: false };
  let spare = budget;
  const allowed = new Set<BlockWatchTarget>();
  // Keep the DNS checks together. Rotate the first worker when capacity is scarce.
  const stable = [...targets].sort((a, b) => a.tier.localeCompare(b.tier) || a.ip.localeCompare(b.ip));
  const rotation = new Map(stable.map((target, i) => {
    const assigned = pairs[(slot + i) % pairs.length]!;
    const points: MonitorPoint[] = assigned.filter(p => !available || available.has(p));
    const unavailable = assigned.filter(p => available && !available.has(p));
    for (let j = 0; points.length < assigned.length && j < backups.length; j++) {
      const replacement = backups[(slot + i + j) % backups.length]!;
      if (available?.has(replacement)) points.push(replacement);
    }
    return [target, {points, unavailable}] as const;
  }));
  const workers = stable.filter(t => t.kind !== "dns");
  const start = slot % (workers.length || 1);
  for (const t of [...targets.filter(t => t.kind === "dns"), ...workers.slice(start), ...workers.slice(0, start)]) {
    const units = rotation.get(t)!.points.length * cost(t) / 2;
    if (!units) continue;
    if (spare < units) { report.skipped++; continue; }
    allowed.add(t);
    spare -= units;
  }
  const quota = {
    report,
    reserveRetry(units: number) {
      if (!limits || report.throttled || units > spare) return false;
      spare -= units;
      return true;
    },
  };
  return {
    quota,
    options(t: BlockWatchTarget) {
      return { quota, skip: !allowed.has(t), ...rotation.get(t)! };
    },
  };
}
