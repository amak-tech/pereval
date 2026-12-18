import { externalAddressAllowed, externalLocation } from "./dedicated-external";
import { dedicatedChecksEnabled, family } from "./dedicated-access";
import { env, isMock } from "./env";
import { dataCenters, starterCost } from "./netgrid";
import { sql } from "./db/client";
import { getSetting } from "./settings";
import type { Admin } from "./admin";
import { HttpError } from "./http";
import { isPublicIPv4 } from "./ip";

export type DedicatedJob = {
  job: string;
  revision: string;
  kind: string;
  operation: string;
  last_error: string | null;
  dispatched_at: string | null;
  target_location: string | null;
  target_provider: string | null;
  phase: string | null;
  instance_id: string | null;
  unordered: boolean;
  external?: boolean;
  target_ip?: string | null;
};

function operationFields() {
  return sql()`o.id as job,o.xmin::text as revision,o.kind,o.status as operation,o.last_error,o.dispatched_at,
    o.target_location,o.instance_id,target.external,host(target.ip) as target_ip,target.status as phase,target.provider_id as target_provider,
    (o.instance_id is null or (target.status='ordering' and target.order_sent_at is null
      and target.provider_id is null and target.node_id is null)) as unordered`;
}

export function canRetry(job: DedicatedJob) {
  return job.operation === "needs_attention" && !(job.dispatched_at && ["reboot", "issue_cert", "reinstall"].includes(job.kind));
}

export function canDelete(job: DedicatedJob) {
  if (!["queued", "retry_wait", "needs_attention"].includes(job.operation)) return false;
  switch (job.kind) {
    case "create":
    case "replace":
      return (
        !job.dispatched_at &&
        (job.unordered ||
          (!!job.external && (job.phase === "booting" || (job.kind === "replace" && job.operation === "needs_attention"))))
      );
    case "reinstall":
      return job.operation === "needs_attention" && job.phase === "released";
    case "reboot":
    case "sync_dns":
    case "issue_cert":
      return true;
    default:
      return false;
  }
}

export async function familyOverview() {
  const provider = await getSetting<{
    balance: number;
    cost: number;
    dedicatedCost: number;
    due7: number;
    due14: number;
    due30: number;
    at: number;
    level: string;
    orphans: string[];
    released?: string[];
    available?: number[];
  }>("netgrid");
  const servers =
    await sql()`select d.id,d.user_id,i.id as instance_id,i.external,d.slug,d.status,d.location,u.email,host(i.ip) ip,i.provider_id,i.provider_hostname,i.paid_until,i.auto_renew,
 c.expires_at,c.applied_at,n.last_seen_at,i.ru_check_at,i.software_version,
 (i.status='ready' and n.enabled and n.kind='dedicated' and n.tenant_user_id=d.user_id) as checkable,
 report.value as ru_report,report.updated_at as ru_checked_at,
 (i.status='ready' and i.node_id is not null and (i.external or (i.provider_id is not null and i.provider_hostname is not null))
   and i.ip is not null and not exists(select from dedicated_instances other where other.server_id=d.id
     and other.id<>i.id and other.status not in ('released','deleted'))) as replaceable,
 (select coalesce(jsonb_agg(j),'[]'::jsonb) from (
    select ${operationFields()} from dedicated_operations o
    left join dedicated_instances target on target.id=o.instance_id and target.server_id=o.server_id
    where o.server_id=d.id and o.status not in ('succeeded','cancelled')
    order by (o.status='needs_attention') desc,o.created_at,o.id) j) as jobs,
 exists(select from subscriptions where user_id=d.user_id and plan='dedicated_family' and status in ('active','cancelled') and period_end>now()) as entitled
 from dedicated_servers d join users u on d.user_id=u.id left join lateral (select * from dedicated_instances where server_id=d.id and status not in ('deleted','released')
 order by (status='ready') desc,created_at desc limit 1) i on true
 left join dedicated_certificates c on c.server_id=d.id left join nodes n on n.id=i.node_id
 left join settings report on report.key='dedicated-ru:' || i.id
 order by d.created_at desc`;
  const revenue =
    await sql()`select s.currency,sum(i.amount::numeric) gross,round(sum(i.amount::numeric)*0.92,2) net from subscriptions s
 join invoices i on i.id=s.parent_contract_id where s.plan='dedicated_family' and s.status='active' and s.period_end>now() group by s.currency`;
  const locations = automationEnabled()
    ? family.locations.filter((l) => provider?.available?.includes(dataCenters[l.id]!)).map(({ id, name }) => ({ id, name }))
    : [];
  // Preserve the summary fields used by the dashboard and the CLI.
  for (const server of servers) {
    const first = server.jobs[0];
    server.job = first?.job ?? null;
    server.kind = first?.kind ?? null;
    server.operation = first?.operation ?? null;
    server.target_location = first?.target_location ?? null;
    server.last_error = first?.last_error ?? null;
    server.dispatched_at = first?.dispatched_at ?? null;
    server.phase = first?.phase ?? null;
    server.target_provider = first?.target_provider ?? null;
  }
  return { provider, servers, revenue, locations, externalEnabled: !isMock() && env().DEDICATED_AUTOMATION === "1",
    checksEnabled: dedicatedChecksEnabled() };
}

export async function queueDedicatedCheck(admin: Admin, id: string, current: string) {
  if (!dedicatedChecksEnabled()) throw new HttpError(409, "Проверки Dedicated отключены или не указан адрес администратора.");
  await sql().begin(async (tx) => {
    // The form pins the instance, never an arbitrary IP. A queued check also
    // covers the six-minute lease held by the automatic post-install worker.
    const [target] = await tx`select d.user_id,host(i.ip) ip,i.ru_check_at
      from dedicated_servers d join dedicated_instances i on i.server_id=d.id
      join nodes n on n.id=i.node_id and n.kind='dedicated' and n.enabled and n.tenant_user_id=d.user_id
      where d.id=${id} and i.id=${current} and i.status='ready' and d.status='ready'
      and exists(select from subscriptions where user_id=d.user_id and plan='dedicated_family'
        and status in ('active','cancelled') and period_end>now())
      and not exists(select from dedicated_operations where server_id=d.id and kind='replace'
        and status not in ('succeeded','cancelled')) for update of d,i`;
    if (!target?.ip || !isPublicIPv4(target.ip)) throw new HttpError(409, "Обновите страницу и проверьте подписку и текущий VPS.");
    if (target.ru_check_at) throw new HttpError(409, "Проверка уже в очереди или выполняется.");
    // Allow config long-poll and nginx reload to enable the temporary probe.
    await tx`update dedicated_instances set ru_check_at=now()+interval '10 seconds' where id=${current}`;
    const details = { admin: admin.email, targetUserId: target.user_id, id, current, ip: target.ip };
    await tx`insert into audit_log(id,user_id,action,details)
      values(${crypto.randomUUID()},${admin.id},'dedicated.check',${JSON.stringify(details)}::text::jsonb)`;
  });
}

function automationEnabled() {
  return !isMock() && env().DEDICATED_AUTOMATION === "1" && env().NETGRID_CONTRACT_VERIFIED === "1";
}

export async function replaceDedicated(admin: Admin, id: string, current: string, location: string) {
  if (!automationEnabled()) throw new HttpError(409, "Автоматическое создание VPS отключено.");
  const dc = dataCenters[location];
  if (!dc || !family.locations.some((l) => l.id === location)) throw new HttpError(400, "Локация недоступна.");
  await sql().begin(async (tx) => {
    const [server] = await tx`select d.user_id from dedicated_servers d
      join dedicated_instances i on i.server_id=d.id and i.id=${current}
      where d.id=${id} and d.status='ready' and i.status='ready' and i.node_id is not null
      and (i.external or (i.provider_id is not null and i.provider_hostname is not null)) and i.ip is not null
      and exists(select from subscriptions where user_id=d.user_id and plan='dedicated_family'
        and status in ('active','cancelled') and period_end>now()) for update of d,i`;
    if (!server) throw new HttpError(409, "Обновите страницу и проверьте подписку и текущий VPS.");
    const [busy] = await tx`select 1 from dedicated_operations where server_id=${id} and status not in ('succeeded','cancelled')
      union all select 1 from dedicated_instances where server_id=${id} and id<>${current} and status not in ('released','deleted')`;
    if (busy) throw new HttpError(409, "Сначала завершите текущую задачу Dedicated.");
    const [available] =
      await tx`select 1 from settings where key='netgrid' and (value->'available') @> jsonb_build_array(${dc}::int)`;
    if (!available) throw new HttpError(409, "Локация сейчас недоступна у NetGrid.");
    const next = crypto.randomUUID();
    await tx`insert into dedicated_instances(id,server_id,dc_id,monthly_cost_cents_eur) values(${next},${id},${dc},${starterCost})`;
    await tx`insert into dedicated_operations(id,server_id,instance_id,previous_instance_id,target_location,kind,idempotency_key)
      values(${crypto.randomUUID()},${id},${next},${current},${location},'replace',${"replace:" + next})`;
    const details = { admin: admin.email, targetUserId: server.user_id, id, current, next, location };
    await tx`insert into audit_log(id,user_id,action,details) values(${crypto.randomUUID()},${admin.id},'dedicated.replace',${JSON.stringify(details)}::text::jsonb)`;
  });
}

export async function attachExternal(admin: Admin, id: string, current: string | null, ip: string) {
  if (isMock() || env().DEDICATED_AUTOMATION !== "1") throw new HttpError(409, "Автоматизация Dedicated отключена.");
  if (!externalAddressAllowed(ip)) throw new HttpError(400, "Укажите публичный IPv4 отдельного VPS.");
  await sql().begin(async (tx) => {
    const [server] = await tx`select d.user_id from dedicated_servers d where d.id=${id}
      and d.status=${current ? "ready" : "pending"}
      and exists(select from subscriptions where user_id=d.user_id and plan='dedicated_family'
        and status in ('active','cancelled') and period_end>now()) for update`;
    if (!server) throw new HttpError(409, "Обновите страницу и проверьте подписку.");
    await tx`select pg_advisory_xact_lock(hashtext(${"dedicated-ip:" + ip}))`;
    if (current) {
      const [active] = await tx`select i.id from dedicated_instances i join nodes n on n.id=i.node_id
        where i.server_id=${id} and i.id=${current} and i.status='ready' and i.ip is not null
        and n.kind='dedicated' and n.tenant_user_id=${server.user_id} and n.enabled
        and (i.external or (i.provider_id is not null and i.provider_hostname is not null)) for update of i`;
      if (!active) throw new HttpError(409, "Изменилась привязка текущего VPS.");
    }
    const [busy] = await tx`select 1 from dedicated_operations where server_id=${id} and status not in ('succeeded','cancelled')
      union all select 1 from dedicated_instances where server_id=${id} and id is distinct from ${current} and status not in ('released','deleted')`;
    if (busy) throw new HttpError(409, "Сначала завершите текущую задачу Dedicated.");
    const [used] = await tx`select 1 from nodes where ip=${ip} and enabled
      union all select 1 from dedicated_instances i where i.ip=${ip}::inet and
        (i.status not in ('released','deleted') or exists(select from dedicated_operations o
          where o.instance_id=i.id and o.kind='reinstall' and o.status not in ('succeeded','cancelled')))`;
    if (used) throw new HttpError(409, "Этот IP уже занят.");
    const next = crypto.randomUUID();
    const kind = current ? "replace" : "create";
    await tx`insert into dedicated_instances(id,server_id,external,ip,dc_id,monthly_cost_cents_eur,status)
      values(${next},${id},true,${ip},0,0,'booting')`;
    if (!current) await tx`update dedicated_servers set status='provisioning',location=${externalLocation} where id=${id}`;
    await tx`insert into dedicated_operations(id,server_id,instance_id,previous_instance_id,target_location,kind,idempotency_key)
      values(${crypto.randomUUID()},${id},${next},${current},${externalLocation},${kind},${"external:" + next})`;
    const details = { admin: admin.email, targetUserId: server.user_id, id, current, next, ip, kind };
    await tx`insert into audit_log(id,user_id,action,details) values(${crypto.randomUUID()},${admin.id},'dedicated.external',${JSON.stringify(details)}::text::jsonb)`;
  });
}

type Selection = { job: string; revision: string };
export async function manageOperation(admin: Admin, id: string, command: "retry" | "delete", selection?: Selection) {
  await sql().begin(async (tx) => {
    const [server] = await tx`select user_id,status from dedicated_servers where id=${id} for update`;
    if (!server) throw new HttpError(404, "Нет сервера.");
    // The CLI can retry a single failed job. The UI must name the exact row it presented.
    const jobs = await tx<DedicatedJob[]>`select ${operationFields()} from dedicated_operations o
      left join dedicated_instances target on target.id=o.instance_id and target.server_id=o.server_id
      where o.server_id=${id} and ${
        selection ? tx`o.id=${selection.job} and o.xmin::text=${selection.revision}` : tx`o.status='needs_attention'`
      } for update of o`;
    const job = jobs[0];
    if (!job || jobs.length !== 1 || (command === "delete" && !selection))
      throw new HttpError(409, "Обновите страницу и выберите конкретную задачу.");
    if (command === "retry") {
      if (!canRetry(job)) throw new HttpError(409, "Повтор недоступен. Проверьте предыдущий запрос.");
      await tx`update dedicated_operations set status='queued',attempts=0,consecutive_errors=0,next_attempt_at=now(),
        lease_until=null,last_error=null where id=${job.job}`;
      if (job.kind === "create") await tx`update dedicated_servers set status='provisioning' where id=${id} and status='error'`;
    } else {
      if (!canDelete(job)) throw new HttpError(409, "Эту задачу нельзя удалить. Проверьте её состояние.");
      if (job.kind === "create" || job.kind === "replace") {
        if (job.instance_id) {
          const [unused] =
            await tx`update dedicated_instances set status='deleted',bootstrap_secret=null where id=${job.instance_id}
            and server_id=${id} and order_sent_at is null and provider_id is null
            and ((status='ordering' and node_id is null) or (external and status in ('booting','installing','verifying')))
            returning id,node_id`;
          if (!unused) throw new HttpError(409, "Проверьте состояние нового VPS.");
          if (unused.node_id)
            await tx`update nodes set enabled=false,tenant_user_id=null,last_health=null
            where id=${unused.node_id} and kind='dedicated' and tenant_user_id=${server.user_id}`;
        }
        if (job.kind === "create") {
          const [reset] = await tx`update dedicated_servers set status='pending',location='',config_version=config_version+1
            where id=${id} and status in ('provisioning','error')
            and not exists(select from dedicated_instances where server_id=${id} and status not in ('deleted','released'))
            returning id`;
          if (!reset) throw new HttpError(409, "Проверьте состояние сервера.");
        }
      }
      if (job.kind === "reinstall") {
        // The old VPS stays rented. Never report provider success or lose track of it.
        const [released] = await tx`insert into settings(key,value)
          select 'dedicated-released:' || provider_id,
            jsonb_build_object('id',provider_id,'hostname',provider_hostname,'ip',host(ip),'reinstallTaskRemovedAt',now())
          from dedicated_instances where id=${job.instance_id} and server_id=${id} and status='released' and provider_id is not null
          on conflict(key) do update set value=settings.value || excluded.value,updated_at=now() returning key`;
        if (!released) throw new HttpError(409, "Проверьте отвязку прежнего VPS.");
      }
      // Keep dispatch evidence and the idempotency key even after removal from the queue.
      await tx`update dedicated_operations set status='cancelled',lease_until=null where id=${job.job}`;
    }
    const details = {
      admin: admin.email,
      targetUserId: server.user_id,
      id,
      job: job.job,
      kind: job.kind,
      instanceId: job.instance_id,
      previousStatus: job.operation,
      dispatchedAt: job.dispatched_at,
    };
    await tx`insert into audit_log(id,user_id,action,details)
      values(${crypto.randomUUID()},${admin.id},${command === "delete" ? "dedicated.operation.delete" : "dedicated.retry"},${JSON.stringify(details)}::text::jsonb)`;
  });
}

export type Command = "retry" | "resync" | "reboot" | "sync_dns" | "issue_cert";
export async function familyAction(admin: Admin, id: string, command: Command) {
  if (command === "retry") return manageOperation(admin, id, command);
  await sql().begin(async (tx) => {
    const [server] = await tx`select * from dedicated_servers where id=${id} for update`;
    if (!server) throw new HttpError(404, "Нет сервера.");
    if (command === "resync") {
      await tx`update dedicated_servers set config_version=config_version+1,last_resync_at=now() where id=${id}`;
    } else {
      if (server.status !== "ready") throw new HttpError(409, "Сервер ещё не готов.");
      const [job] = await tx`insert into dedicated_operations(id,server_id,instance_id,kind,idempotency_key)
        select ${crypto.randomUUID()},server_id,id,${command},${command + ":" + crypto.randomUUID()} from dedicated_instances
        where server_id=${id} and status='ready' and (provider_id is not null or (external and ${command}::text<>'reboot'))
        and not exists(select from dedicated_operations where server_id=${id}
          and ((kind in ('replace',${command}) and status not in ('succeeded','cancelled'))
          or (kind=${command} and (status<>'cancelled' or dispatched_at is not null)
            and greatest(created_at,dispatched_at)>now()-interval '5 minutes')))
        returning id`;
      if (!job) throw new HttpError(409, "VPS недоступен, задача ещё открыта или с запроса прошло меньше пяти минут.");
    }
    await tx`insert into audit_log(id,user_id,action,details) values(${crypto.randomUUID()},${admin.id},${"dedicated." + command},${JSON.stringify({ admin: admin.email, targetUserId: server.user_id, id })}::text::jsonb)`;
  });
}
