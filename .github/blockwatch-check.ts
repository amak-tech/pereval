import { db, schema, sql } from "@/lib/db/client";
import { collectBlockWatchTargets, probeAdhocIps } from "@/jobs/blockwatch";

// Public Actions logs must never contain a tenant's IP, node name, response,
// measurement URL or raw error. Keep this run separate from scheduled alerts.
async function verify() {
  const nodes = await db().select().from(schema.nodes);
  const targets = collectBlockWatchTargets(nodes).filter(t => t.kind !== "dns");
  const results = await probeAdhocIps(targets.map(t => t.ip), {}, nodes);
  let complete = results.length === targets.length;
  const samples: typeof results = [];
  for (const tier of ["free", "pro", "dedicated"] as const) {
    const group = results.filter(r => r.tier === tier);
    const sample = group.find(r => r.method === "HTTPS/443" && r.ruProbe?.ok && !r.publicProbe?.error);
    if (sample) samples.push(sample);
    else complete = false;
    for (const [index, entry] of group.entries()) {
      const relay = entry.dedicatedHttps ? [entry.dedicatedHttps] : entry.proHttps;
      const ru = entry.ruProbe;
      const closed = entry.publicProbe?.closed;
      const ok = entry.status === "ok" && entry.method === "HTTPS/443" && !!ru?.ok && ru.ok === ru.total &&
        (tier === "free" || (closed && !!relay?.length && relay.every(r => r.ok)));
      if (!ok) complete = false;
      console.log("Probe", tier, index + 1, entry.status, entry.method,
        "RU", (ru?.ok ?? 0) + "/" + (ru?.total ?? 0),
        "CP", relay ? relay.map(r => r.ok ? "ok" : r.stage).join(",") : entry.cpReachable ? "tcp" : "down",
        "closed", closed ?? "-", "DE", entry.control?.ok ?? "-",
        "API", ru?.error?.match(/\b[45]\d\d\b/)?.[0] ?? (ru?.error ? "error" : "-"),
        "points", ru?.nodes.map(n => "AS" + (Number(n.asn) || 0) + "/" + (n.ok ? "ok" : n.stage ?? "unknown")).join(",") || "-");
    }
  }
  // Sample several cities per ASN on one confirmed relay per tier. Never overlap
  // two windows for a node or count a TCP/ICMP fallback as successful HTTPS.
  for (const asn of [12389, 8359, 3216]) {
    const checks = await probeAdhocIps(samples.map(t => t.ip), { asn, probeLimit: 3 }, nodes);
    for (const entry of checks) {
      const points = entry.ruProbe?.nodes.filter(n => n.asn === asn) ?? [];
      const ok = entry.status === "ok" && entry.method === "HTTPS/443" && !!points.length &&
        points.length === entry.ruProbe?.total && points.every(n => n.ok) &&
        (entry.tier === "free" || entry.publicProbe?.closed);
      if (!ok) complete = false;
      console.log("Access", entry.tier, "AS" + asn, entry.method, entry.status,
        "closed", entry.publicProbe?.closed ?? "-", "points", points.map(n => {
          const city = /^(Ilanskiy|Kostroma|Yoshkar-Ola|Tyumen|Novosibirsk|Rostov-on-Don|Kaliningrad)$/.test(n.city)
            ? n.city : "other";
          return [city, n.ok ? "ok" : n.stage ?? "unknown", Number(n.latencyMs) || "-"].join("/");
        }).join(",") || "-");
    }
  }
  if (!complete) process.exitCode = 2;
}

try {
  await verify();
} catch {
  console.error("Could not verify relay measurements. Check the control plane.");
  process.exitCode = 1;
} finally {
  await sql().end({ timeout: 2 });
}
