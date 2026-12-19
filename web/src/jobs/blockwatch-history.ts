import { and, count, desc, eq, gt, isNull, lte, sql } from "drizzle-orm";
import { db, schema, sql as client } from "@/lib/db/client";
import { HttpError } from "@/lib/http";
import { INTERVAL_MS } from "./blockwatch-plan";
import type { BlockWatchReport, RuProbeSummary } from "./blockwatch";

const history = schema.blockwatchHistory;
export const HISTORY_MS = 72 * 60 * 60_000;
const cutoff = (now: Date) => new Date(+now - HISTORY_MS);
export const PAGE_ROWS = 60;

// Only per-point outcomes go into history. Never persist raw HTTP bodies,
// credentials, Globalping identifiers or other parts of the node registration.
export function historyRows(report: BlockWatchReport) {
  const rows: (typeof history.$inferInsert)[] = [];
  for (const entry of report.nodes) {
    const relays = entry.dedicatedHttps ? [entry.dedicatedHttps] : entry.proHttps;
    const cpHttps = relays?.some(r => r.ok === false) ? false : relays?.length && relays.every(r => r.ok) ? true : null;
    const probes: Record<string, RuProbeSummary | null> = { [entry.method ?? "HTTPS/443"]: entry.ruProbe, ...entry.dns };
    for (const [method, summary] of Object.entries(probes)) {
      if (!summary) continue;
      for (const point of entry.unavailable ?? []) {
        rows.push({ checkedAt: new Date(report.checkedAt), tier: entry.tier, node: entry.name, ip: entry.ip,
          method, city: point.city, asn: point.asn, ok: null, stage: "probe", detail: "Точки нет в списке Globalping",
          cpReachable: entry.cpReachable, cpHttps });
      }
      for (const n of summary.nodes) {
        if (!n.asn || !n.city) continue;
        const initial = summary.first?.nodes.find(p => p.asn === n.asn && p.city === n.city);
        const diagnostic = method === entry.method;
        rows.push({
          checkedAt: new Date(report.checkedAt), tier: entry.tier, node: entry.name, ip: entry.ip,
          method, city: n.city, asn: n.asn, ok: n.ok, stage: n.stage, latencyMs: n.latencyMs,
          detail: (n.error || n.answer || summary.error || (diagnostic && entry.publicProbe?.error) || "").slice(0, 240) || null,
          first: initial ? { ok: initial.ok, latencyMs: initial.latencyMs, error: initial.error?.slice(0, 240) ?? null } : null,
          cpReachable: entry.cpReachable, cpHttps, closed: entry.publicProbe?.closed,
          control: diagnostic && entry.control?.responded ? !!entry.control.ok : null,
        });
      }
    }
  }
  return rows;
}

// A manual check, another jobs replica and the CLI share the same quota.
// The transaction holds only the advisory lock. No table is locked during I/O.
export function withBlockwatchLock<T>(run: () => Promise<T>) {
  return client().begin(async tx => {
    const [row] = await tx`select pg_try_advisory_xact_lock(hashtext('pereval:blockwatch')) as acquired`;
    if (!row?.acquired) throw new HttpError(409, "Проверка уже запущена.");
    return run();
  });
}

export async function blockwatchDue(now: Date) {
  // Cleanup also runs when a previous sweep failed or there is no quota.
  await db().delete(history).where(lte(history.checkedAt, cutoff(now)));
  const [last] = await db().select({ checkedAt: history.checkedAt }).from(history)
    .orderBy(desc(history.checkedAt)).limit(1);
  return !last || +now - +last.checkedAt >= INTERVAL_MS;
}

export async function saveBlockwatchHistory(report: BlockWatchReport) {
  const rows = historyRows(report);
  if (rows.length) await db().insert(history).values(rows);
}

export type HistoryFilter = { ip?: string; tier?: string; asn?: number; city?: string; method?: string; result?: string; page?: number };

export async function readBlockwatchHistory(filter: HistoryFilter, now = new Date()) {
  const recent = gt(history.checkedAt, cutoff(now));
  const where = and(recent, filter.ip ? eq(history.ip, filter.ip) : undefined,
    filter.tier ? eq(history.tier, filter.tier) : undefined,
    filter.asn ? eq(history.asn, filter.asn) : undefined,
    filter.city ? eq(history.city, filter.city) : undefined,
    filter.method ? eq(history.method, filter.method) : undefined);
  const detail = and(where, filter.result === "failed" ? eq(history.ok, false)
    : filter.result === "missing" ? isNull(history.ok) : filter.result === "ok" ? eq(history.ok, true) : undefined);
  const page = Math.min(10000, Math.max(1, Math.floor(filter.page || 1)));
  const [summary, nodes, rows] = await Promise.all([
    db().select({
      asn: history.asn, city: history.city, total: count(), measured: count(history.ok),
      passed: sql<number>`count(*) filter (where ${history.ok})`.mapWith(Number),
      tls: sql<number>`count(*) filter (where ${history.stage}='tls')`.mapWith(Number),
      avg: sql<number | null>`round(avg(${history.latencyMs}) filter (where ${history.ok}))::int`,
    }).from(history).where(where).groupBy(history.asn, history.city).orderBy(history.asn, history.city),
    db().selectDistinct({ ip: history.ip, node: history.node, tier: history.tier }).from(history)
      .where(recent).orderBy(history.tier, history.node),
    db().select().from(history).where(detail).orderBy(desc(history.checkedAt), history.id)
      .limit(PAGE_ROWS + 1).offset((page - 1) * PAGE_ROWS),
  ]);
  return { summary, nodes, rows: rows.slice(0, PAGE_ROWS), more: rows.length > PAGE_ROWS, page };
}
