import type { TransactionSql } from "postgres";
import { sql } from "./db/client";
import { HttpError } from "./http";
import { catalog } from "./catalog";
import { normalizeDomain, parents, parseList } from "./domain-list";
import type { Admin } from "./admin";

export const sources = { rkn: "Роскомнадзор", mininform: "Мининформ Беларуси", manual: "Внутренний список" };
export type Source = keyof typeof sources;
export type Preview = {
  id: string; lines: number; invalid: number; errors: number[]; duplicates: number;
  total: number; added: number; removed: number; large: boolean;
  conflicts: string[]; affected: number; blocked: boolean;
};
const oldId = async (tx: TransactionSql, source: string, version: number) =>
  (await tx`select id from domain_blocklist_imports where source_id=${source} and published_version=${version}`)[0]?.id ?? "";

async function audit(tx: TransactionSql, admin: Admin, action: string, source: string, id: string) {
  await tx`insert into audit_log (id,user_id,action,details) values
    (${crypto.randomUUID()},${admin.id},${action},${JSON.stringify({ admin: admin.email, source, importId: id })}::text::jsonb)`;
}

async function overlap(tx: TransactionSql, id: string) {
  const custom = await tx`select domain,service_id from dedicated_custom_domains`;
  const names = new Set(catalog.categories.flatMap(c => c.services.flatMap(s => s.domains)));
  const targets = new Map<string, Set<string>>();
  for (const name of [...names, ...custom.map(row => row.domain)]) {
    for (const suffix of parents(name)) {
      if (!targets.has(suffix)) targets.set(suffix, new Set());
      targets.get(suffix)!.add(name);
    }
  }
  const matches = new Set<string>();
  // A restricted parent covers a catalog host. A restricted child also needs
  // an exception when a catalog host covers the whole subtree.
  for await (const rows of tx`select domain from domain_blocklist_entries where import_id=${id}`.cursor(5000)) {
    for (const { domain } of rows) {
      targets.get(domain)?.forEach(name => matches.add(name));
      for (const suffix of parents(domain)) if (targets.get(suffix)?.has(suffix)) matches.add(suffix);
    }
  }
  return {
    conflicts: [...names].filter(n => matches.has(n)),
    affected: new Set(custom.filter(r => matches.has(r.domain)).map(r => r.service_id)).size,
  };
}

export async function previewList(admin: Admin, source: Source, mode: "replace" | "append" | "remove" | "rollback",
  body: ReadableStream<Uint8Array> | null, revision?: string) {
  return sql().begin(async tx => {
    await tx`insert into domain_blocklist_sources (id) values (${source}) on conflict do nothing`;
    const [current] = await tx`select version from domain_blocklist_sources where id=${source}`;
    const old = await oldId(tx, source, current!.version);
    const id = crypto.randomUUID();
    await tx`insert into domain_blocklist_imports (id,source_id,base_version,author,digest,mode,report)
      values (${id},${source},${current!.version},${admin.email},'',${mode},'{}')`;
    let stats = { lines: 0, valid: 0, invalid: 0, errors: [] as number[], digest: "" };
    if (mode === "rollback") {
      const [previous] = await tx`select id,digest from domain_blocklist_imports
        where source_id=${source} and id=${revision ?? ""} and published_version < ${current!.version}`;
      if (!previous) throw new HttpError(409, "Версия недоступна для отката.");
      await tx`insert into domain_blocklist_entries select ${id},domain from domain_blocklist_entries where import_id=${previous.id}`;
      stats.digest = previous.digest;
    } else {
      if (!body) throw new HttpError(400, "Выберите файл.");
      stats = await parseList(body, async rows => {
        await tx`insert into domain_blocklist_entries (import_id,domain)
          select ${id},unnest(${rows}::text[]) on conflict do nothing`;
      });
    }
    const [input] = await tx`select count(*)::int as n from domain_blocklist_entries where import_id=${id}`;
    if (mode === "remove") {
      if (source !== "manual" || input!.n !== 1 || stats.invalid) throw new HttpError(400, "Укажите один внутренний домен.");
      const [row] = await tx`delete from domain_blocklist_entries where import_id=${id} returning domain`;
      const [existing] = await tx`select 1 from domain_blocklist_entries where import_id=${old} and domain=${row!.domain}`;
      if (!existing) throw new HttpError(400, "Нет такого внутреннего ограничения.");
      await tx`insert into domain_blocklist_entries select ${id},domain from domain_blocklist_entries
        where import_id=${old} and domain <> ${row!.domain}`;
    } else if (mode === "append") {
      await tx`insert into domain_blocklist_entries select ${id},domain from domain_blocklist_entries
        where import_id=${old} on conflict do nothing`;
    }
    const [diff] = await tx`select count(a.domain)::int as total, count(b.domain)::int as prior,
      count(*) filter (where a.domain is null)::int as removed, count(*) filter (where b.domain is null)::int as added
      from (select domain from domain_blocklist_entries where import_id=${id}) a
      full join (select domain from domain_blocklist_entries where import_id=${old}) b using(domain)`;
    const report: Preview = {
      id, lines: stats.lines, invalid: stats.invalid, errors: stats.errors,
      duplicates: mode === "rollback" ? 0 : stats.valid - input!.n,
      total: diff!.total, added: diff!.added, removed: diff!.removed, large: diff!.removed * 5 > diff!.prior,
      blocked: (mode !== "rollback" && !input!.n) || (mode === "replace" && !!stats.invalid),
      ...await overlap(tx, id),
    };
    await tx`update domain_blocklist_imports set digest=${stats.digest}, report=${JSON.stringify(report)}::text::jsonb where id=${id}`;
    await audit(tx, admin, "blocklist.preview", source, id);
    return report;
  });
}

export async function publishList(admin: Admin, id: string, confirmLarge: boolean) {
  await sql().begin(async tx => {
    await tx`select pg_advisory_xact_lock(71003125)`;
    const [draft] = await tx`select * from domain_blocklist_imports where id=${id} and author=${admin.email}
      and published_version is null and created_at > now() - interval '24 hours' for update`;
    if (!draft || draft.report?.blocked !== false || (draft.report.large && !confirmLarge))
      throw new HttpError(409, "Проверьте отчёт и подтвердите изменения.");
    const [next] = await tx`update domain_blocklist_sources set version=version+1,published_at=now()
      where id=${draft.source_id} and version=${draft.base_version} returning version`;
    if (!next) throw new HttpError(409, "Источник изменился. Повторите предварительный просмотр.");
    await tx`update domain_blocklist_imports set published_version=${next.version} where id=${id}`;
    // Recompute from the union. Never restore a domain still restricted by another source.
    await tx`with decisions as (
      select d.service_id,d.domain,exists (
        select 1 from domain_blocklist_sources s
        join domain_blocklist_imports i on i.source_id=s.id and i.published_version=s.version
        join domain_blocklist_entries e on e.import_id=i.id
        where e.domain=any(array(select array_to_string((string_to_array(d.domain,'.'))[n:],'.')
          from generate_series(1,array_length(string_to_array(d.domain,'.'),1)-1) n))
      ) as restricted from dedicated_custom_domains d
    ) update dedicated_custom_domains d set status=case when x.restricted then 'restricted' else 'pending' end
      from decisions x where d.domain=x.domain and d.service_id=x.service_id
      and (d.status='restricted') <> x.restricted`;
    await tx`update dedicated_servers set config_version=config_version+1`;
    await tx`select pg_notify('pereval_node_config','blocklist')`;
    await audit(tx, admin, "blocklist." + draft.mode, draft.source_id, id);
  });
}

export async function checkDomain(raw: string) {
  const name = normalizeDomain(raw);
  if (!name) throw new HttpError(400, "Некорректный домен.");
  const db = sql();
  const rows = await db`select s.id,e.domain from domain_blocklist_sources s
    join domain_blocklist_imports i on i.source_id=s.id and i.published_version=s.version
    left join domain_blocklist_entries e on e.import_id=i.id and e.domain=any(${parents(name)}::text[])`;
  return { name, ready: ["rkn","mininform"].every(id => rows.some(r => r.id === id)),
    matches: rows.filter(r => r.domain).map(r => ({ source: sources[r.id as Source], domain: String(r.domain) })) };
}

export async function currentConflicts() {
  return sql().begin(async tx => {
    const active = await tx`select i.id from domain_blocklist_sources s join domain_blocklist_imports i
      on i.source_id=s.id and i.published_version=s.version`;
    const conflicts = new Set<string>();
    for (const row of active) {
      const report = await overlap(tx, row.id);
      report.conflicts.forEach(domain => conflicts.add(domain));
    }
    return [...conflicts].sort();
  });
}

export async function registryOverview() {
  const db = sql();
  const rows = await db`select s.id,s.version,s.published_at,i.report from domain_blocklist_sources s
    join domain_blocklist_imports i on i.source_id=s.id and i.published_version=s.version`;
  const status = await db`select key,value from settings where key in
    ('domain-feed:rkn','domain-feed:mininform','domain-feed-error:rkn','domain-feed-error:mininform')`;
  const settings = new Map(status.map(r => [r.key,r.value]));
  return (Object.keys(sources) as Source[]).map(key => {
    const feed = settings.get("domain-feed:"+key);
    const failure = settings.get("domain-feed-error:"+key);
    const row = rows.find(r => r.id === key);
    return {
      key, label: sources[key],
      checked: feed && feed.version === row?.version ? new Date(feed.checked) : undefined,
      failed: !!failure && failure > (feed?.checked ?? 0),
      version: Number(row?.version ?? 0),
      total: Number(row?.report.total ?? 0), published: row ? new Date(row.published_at) : undefined,
      conflicts: (row?.report.conflicts ?? []) as string[],
    };
  });
}
