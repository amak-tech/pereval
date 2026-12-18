import type { TransactionSql } from "postgres";
import { isIPv4 } from "node:net";
import raw from "@/generated/services.json";
import { catalog } from "./catalog";
import { supportsProxyProbe } from "./dedicated-access";
import { sql, type schema } from "./db/client";
import { sha256Hex } from "./crypto";
import { HttpError } from "./http";
import { normalizeDomain, parents } from "./domain-list";

type Node = typeof schema.nodes.$inferSelect;
const cfg = raw.dedicated;
const checkDomain = catalog.meta.check_domain;
const revision = sha256Hex(JSON.stringify([cfg, catalog.categories, catalog.passthrough, checkDomain]));
export const CONFIG_CHANNEL = "pereval_node_config";

// Recheck the assignment even when a long poll was authenticated before a reassignment.
async function binding(tx: TransactionSql, node: Node) {
  if (node.kind !== "dedicated" || !node.tenantUserId) throw new HttpError(403, "Нет арендатора.");
  const [record] = await tx`select s.id, s.slug, s.config_version, s.disabled_categories, s.status,
      i.id as instance, host(i.ip) as ip, i.status as phase,
      i.software_version,
      (i.status in ('installing','verifying') or i.ru_check_at is not null) as proxy_probe,
      exists(select 1 from subscriptions sub where sub.user_id=s.user_id
        and sub.plan='dedicated_family' and sub.status in ('active','cancelled')
        and sub.period_end>now()) as entitled
    from nodes n join dedicated_instances i on i.node_id=n.id
    join dedicated_servers s on s.id=i.server_id and s.user_id=n.tenant_user_id
    where n.id=${node.id} and n.enabled and n.kind='dedicated' and n.secret_hash=${node.secretHash}
      and n.tenant_user_id=${node.tenantUserId} and i.status in ('installing','verifying','ready')
      and s.status in ('provisioning','ready','suspended','expired')`;
  if (!record || !isIPv4(record.ip)) throw new HttpError(403, "Нет действующей привязки Dedicated.");
  const { software_version, ...row } = record;
  // A manual check cannot enable a route on a legacy VPS. Avoid reloading it.
  if (row.phase === "ready" && !supportsProxyProbe(software_version)) row.proxy_probe = false;
  const version = sha256Hex(JSON.stringify([revision, { ...row, proxy_probe: row.proxy_probe || undefined }]));
  return { row, version };
}

export async function dedicatedVersion(node: Node) {
  return sql().begin(async tx => (await binding(tx,node)).version);
}

export function buildDomains(disabled: string[], extras: string[], excluded: string[], restrictions: string[]) {
  const deny = new Set([...catalog.passthrough.domains, ...excluded, ...restrictions]);
  const allow = new Set<string>();
  for (const category of catalog.categories) {
    for (const service of category.services) {
      for (const name of service.exclude_domains ?? []) deny.add(name);
      for (const name of service.domains) (disabled.includes(category.id) ? deny : allow).add(name);
    }
  }
  for (const name of extras) allow.add(name);
  const allowed = [...allow].filter(name => !parents(name).some(d => deny.has(d))).sort();
  return { allowed, excluded: [...deny].sort() };
}

export async function dedicatedSnapshot(node: Node) {
  return sql().begin("isolation level repeatable read read only", async tx => {
    const { row, version } = await binding(tx,node);
    const mode = !row.entitled || ["suspended", "expired"].includes(row.status) ? "plain" : "proxy";
    const sources = await tx`select id from domain_blocklist_sources where version>0`;
    const ready = ["rkn","mininform"].every(id => sources.some(s => s.id === id));
    const extra = ready ? await tx`select d.domain from dedicated_custom_domains d
      join dedicated_custom_services c on d.service_id=c.id
      where c.server_id=${row.id} and c.enabled and d.status in ('pending','active','applied')` : [];
    const exclusions = await tx`select domain from dedicated_exclusions where server_id=${row.id}`;
    const names = extra.map(r => String(r.domain));
    // Existing nodes already proxy these domains with their normal DNS and SNI ACL.
    if (mode === "proxy" && checkDomain) names.push(checkDomain);
    const base = buildDomains(row.disabled_categories,names,exclusions.map(r => r.domain),[]);
    // Only send relevant restrictions, including forbidden children of allowed domains.
    const suffixes = [...new Set(base.allowed.flatMap(parents))];
    const restricted = await tx`with active as (select e.domain from domain_blocklist_sources s
      join domain_blocklist_imports i on i.source_id=s.id and i.published_version=s.version
      join domain_blocklist_entries e on e.import_id=i.id
    )
    select distinct domain from active where domain=any(${suffixes}::text[])
    union
    select distinct e.domain from active e
      cross join lateral generate_series(2,array_length(string_to_array(e.domain,'.'),1)-1) n
      join unnest(${base.allowed}::text[]) a on true
    where array_to_string((string_to_array(e.domain,'.'))[n:],'.')=a`;
    const domains = buildDomains(row.disabled_categories,names,base.excluded,restricted.map(r => r.domain));
    const ips = await tx`select host(ip) as ip from dedicated_ip_bindings where server_id=${row.id} and ip is not null`;
    const profiles = await tx`select id,token_hash,previous_hash,
        extract(epoch from previous_until)::bigint::text as previous_until
      from dedicated_profiles where server_id=${row.id} and revoked_at is null`;
    const [cert] = await tx`select fullchain from dedicated_certificates where server_id=${row.id}`;
    const domain = cfg.domain ? normalizeDomain(row.slug + "." + cfg.domain) : null;
    return { version, instance: row.instance, kind: "dedicated", ip: row.ip, domain, mode,
      proxy_probe: mode === "proxy" && row.proxy_probe,
      cert_sha: cert ? sha256Hex(cert.fullchain) : null, limits: cfg.limits, profiles, ips: ips.map(i => i.ip), ...domains };
  });
}

export async function dedicatedReport(node: Node, report: {
  cert_sha?: string; seen?: Record<string,number>; instance: string; version: string; software: string; state: "applied" | "failed";
}) {
  await sql().begin(async tx => {
    const { row, version } = await binding(tx,node);
    if (report.instance !== row.instance || report.version !== version) throw new HttpError(409,"Версия устарела.");
    if(report.cert_sha && report.state==="applied"){
      const [cert]=await tx`select fullchain from dedicated_certificates where server_id=${row.id} for update`;
      if(!cert || sha256Hex(cert.fullchain)!==report.cert_sha)throw new HttpError(409,"Сертификат изменился.");
      await tx`update dedicated_certificates set applied_at=now() where server_id=${row.id} and applied_at is null`;
    }
    for (const [id, seen] of Object.entries(report.seen ?? {}).slice(0,cfg.limits.max_profiles)) {
      await tx`update dedicated_profiles set last_seen_at=least(now(),to_timestamp(${seen}))
        where id=${id} and server_id=${row.id} and revoked_at is null
        and (last_seen_at is null or last_seen_at < to_timestamp(${seen}))`;
    }
    await tx`update dedicated_instances set software_version=${report.software}
      where id=${row.instance} and node_id=${node.id}`;
    await tx`update nodes set last_health=${JSON.stringify({state:report.state,instance:report.instance,software:report.software,version:report.version, configVersion:row.config_version, at:new Date().toISOString()})}::text::jsonb
      where id=${node.id} and tenant_user_id=${node.tenantUserId!}`;
  });
}
