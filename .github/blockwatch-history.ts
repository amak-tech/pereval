import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { eq } from "drizzle-orm";
import { db, schema, sql } from "@/lib/db/client";
import { getBlockWatchStatus, GLOBALPING_API_BASE, type GlobalpingMeasurementResponse } from "@/jobs/blockwatch";
import { historyRows, readBlockwatchHistory } from "@/jobs/blockwatch-history";
import { monitorPoints, planRound } from "@/jobs/blockwatch-plan";

// Read-only post-deployment check. Only counts and fixed locations may enter
// public Actions logs. Do not start a sweep or send alert emails.
async function verify() {
  const digest = createHash("sha256").update(readFileSync("migrations/0013_spooky_kylun.sql")).digest("hex");
  const [migration] = await sql()`select exists(select from drizzle.__drizzle_migrations where hash=${digest}) applied,
    (select count(*)::int from pg_indexes where schemaname='public' and tablename='blockwatch_history'
      and indexname in ('blockwatch_history_time_idx','blockwatch_history_point_idx')) indexes`;
  console.log("Migration 0013", migration?.applied === true, "indexes", Number(migration?.indexes));
  if (!migration?.applied || migration.indexes !== 2) throw Error();

  const report = await getBlockWatchStatus();
  if (!report?.quota) throw Error();
  const at = new Date(report.checkedAt);
  const { requested, budget, skipped, throttled } = report.quota;
  console.log("Sweep", at.toISOString(), "requested", +requested, "budget", +budget, "skipped", +skipped, "429", !!throttled);
  const rows = await db().select().from(schema.blockwatchHistory).where(eq(schema.blockwatchHistory.checkedAt, at));
  const expected = historyRows(report);
  const signatures = (items: typeof expected) => items.map(r => JSON.stringify(
    [r.tier, r.ip, r.asn, r.city, r.method, r.ok, r.latencyMs, r.stage, r.closed, r.first?.ok])).sort();
  const equal = JSON.stringify(signatures(rows)) === JSON.stringify(signatures(expected));
  const [history] = await sql()`select count(distinct checked_at)::int sweeps, count(*)::int total
    from blockwatch_history where checked_at > now() - interval '72 hours'`;
  console.log("History 72h", history?.sweeps, "sweeps", history?.total, "rows. Latest", rows.length, "match", equal);
  const [previous] = await sql()`select max(checked_at) as at from blockwatch_history
    where checked_at < ${at.toISOString()}::timestamptz and checked_at > now() - interval '72 hours'`;
  if (previous?.at) {
    const [fallback] = await sql()`select count(distinct (tier, ip))::int nodes,
      count(distinct (tier, ip)) filter (where detail like 'Узел не подтвердил открытие HTTPS%')::int timeouts
      from blockwatch_history where checked_at = ${new Date(previous.at).toISOString()}::timestamptz
      and method in ('ICMP', 'TCP/443')`;
    console.log("Previous sweep fallback nodes", fallback?.nodes, "opening ACK timeouts recorded", fallback?.timeouts);
    const [rotation] = await sql()`with pairs as (
      select checked_at, tier, ip, array_agg(distinct (asn::text || '/' || city) order by (asn::text || '/' || city)) as locations
      from blockwatch_history where checked_at in (${new Date(previous.at).toISOString()}::timestamptz, ${at.toISOString()}::timestamptz) and method in ('HTTPS/443', 'ICMP', 'TCP/443') and ok is not null
      group by checked_at, tier, ip
    )
    select count(*)::int compared, count(*) filter (where a.locations <> b.locations)::int changed
    from pairs a join pairs b using(tier,ip) where a.checked_at < b.checked_at`;
    console.log("Previous sweep", new Date(previous.at).toISOString(), "changed measured locations", rotation?.changed, "of", rotation?.compared);
  }
  const targets = report.nodes.map(n => ({...n, weight: 1, probeHost: ""}));
  const plan = planRound(targets, at, null);
  const paired = targets.filter(t => plan.options(t).points.every(p =>
    rows.some(r => r.tier === t.tier && r.ip === t.ip && r.method === t.method && r.asn === p.asn && r.city === p.city)));
  console.log("Assigned pairs accounted for", paired.length, "of", targets.length);
  for (const tier of ["free", "pro", "dedicated"]) {
    const group = targets.filter(t => t.tier === tier && t.kind !== "dns");
    const checks = group.flatMap(t => t.method === "HTTPS/443" ? t.ruProbe?.nodes ?? [] : []);
    console.log("Relays", tier, group.length, "HTTPS pass", checks.filter(r => r.ok).length, "fail",
      checks.filter(r => r.ok === false).length, "missing", checks.filter(r => r.ok === null).length,
      "closed", group.filter(t => t.publicProbe?.closed).length,
      "opening ACK timeouts", group.filter(t => t.publicProbe?.error?.startsWith("Узел не подтвердил открытие HTTPS")).length);
  }
  for (const method of ["UDP/53", "TCP/53", "HTTPS/443"]) {
    const points = rows.filter(r => r.method === method);
    console.log("Protocol", method, "pass", points.filter(r => r.ok).length, "fail",
      points.filter(r => r.ok === false).length, "missing", points.filter(r => r.ok === null).length);
  }
  const measuredTargets = targets.filter(t => t.method === "HTTPS/443" && t.ruProbe?.responded &&
    (t.kind === "dns" || t.tier === "free" || t.publicProbe?.closed));
  console.log("Relays and DNS with real HTTPS results and required close ACKs", measuredTargets.length, "of", targets.length);
  const view = await readBlockwatchHistory({method:"HTTPS/443"});
  for (const p of monitorPoints) {
    const group = rows.filter(r => r.method === "HTTPS/443" && r.asn === p.asn && r.city === p.city);
    if (!group.length) continue;
    console.log("Location", p.asn, p.city, "pass", group.filter(r => r.ok).length, "fail",
      group.filter(r => r.ok === false).length, "tls", group.filter(r => r.stage === "tls").length,
      "missing", group.filter(r => r.ok === null).length);
  }
  const measured = view.summary.filter(s => s.measured);
  let verified = 0;
  for (const point of measured) {
    const filtered = await readBlockwatchHistory({ method: "HTTPS/443", asn: point.asn, city: point.city });
    if (filtered.rows.length && filtered.rows.every(r => r.asn === point.asn && r.city === point.city && r.method === "HTTPS/443") &&
        filtered.summary.length === 1 && filtered.summary[0]?.measured === point.measured) verified++;
  }
  const filterOk = verified > 0 && verified === measured.length;
  console.log("Admin filters", verified, "of", measured.length);
  // Check a public measurement per tier independently of the stored city labels.
  for (const tier of ["free", "pro", "dedicated"]) {
    const sample = targets.find(t => t.tier === tier && t.kind !== "dns" && t.method === "HTTPS/443" && t.ruProbe?.ok);
    const id = sample?.ruProbe?.requestId;
    if (!sample || !id || !/^[a-zA-Z0-9_-]+$/.test(id)) throw Error();
    const res = await fetch(GLOBALPING_API_BASE + "/measurements/" + id, { signal: AbortSignal.timeout(8000) });
    if (!res.ok) throw Error();
    const raw: GlobalpingMeasurementResponse = await res.json();
    const matches = sample.ruProbe!.nodes.filter(n => n.ok).every(n => raw.results?.some(({probe,result}) =>
      probe?.country === "RU" && probe.asn === n.asn && probe.city === n.city && result?.tls?.authorized &&
      result.statusCode === 200 && result.resolvedAddress === sample.ip));
    console.log("Globalping sample", tier, matches);
    if (!matches) throw Error();
  }
  if (!equal || !filterOk || measuredTargets.length !== targets.length || !targets.length || paired.length !== targets.length || requested > budget ||
      Date.now() - +at > 40 * 60_000) throw Error();
}

try {
  await verify();
} catch {
  console.log("History verification incomplete. Inspect the CP privately.");
  process.exitCode = 1;
} finally {
  await sql().end({ timeout: 2 });
}
