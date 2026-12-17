import { family } from "./dedicated-access";
import { env, isMock } from "./env";
import { dataCenters, starterCost } from "./netgrid";
import { sql } from "./db/client";
import { getSetting } from "./settings";
import type { Admin } from "./admin";
import { HttpError } from "./http";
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
    await sql()`select d.id,d.user_id,i.id as instance_id,d.slug,d.status,d.location,u.email,host(i.ip) ip,i.provider_id,i.provider_hostname,i.paid_until,i.auto_renew,
 c.expires_at,c.applied_at,n.last_seen_at,j.kind,j.status as operation,j.last_error,j.id as job,j.target_location,j.dispatched_at,target.status as phase,target.provider_id as target_provider,
 exists(select from subscriptions where user_id=d.user_id and plan='dedicated_family' and status in ('active','cancelled') and period_end>now()) as entitled
 from dedicated_servers d join users u on d.user_id=u.id left join lateral (select * from dedicated_instances where server_id=d.id and status not in ('deleted','released')
 order by (status='ready') desc,created_at desc limit 1) i on true
 left join dedicated_certificates c on c.server_id=d.id left join nodes n on n.id=i.node_id
 left join lateral (select * from dedicated_operations where server_id=d.id and status<>'succeeded' order by (status='needs_attention') desc,created_at limit 1) j on true left join dedicated_instances target on target.id=j.instance_id order by d.created_at desc`;
  const revenue =
    await sql()`select s.currency,sum(i.amount::numeric) gross,round(sum(i.amount::numeric)*0.92,2) net from subscriptions s
 join invoices i on i.id=s.parent_contract_id where s.plan='dedicated_family' and s.status='active' and s.period_end>now() group by s.currency`;
  const locations = automationEnabled()
    ? family.locations.filter((l) => provider?.available?.includes(dataCenters[l.id]!)).map(({ id, name }) => ({ id, name }))
    : [];
  return { provider, servers, revenue, locations };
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
      and i.provider_id is not null and i.provider_hostname is not null and i.ip is not null
      and exists(select from subscriptions where user_id=d.user_id and plan='dedicated_family'
        and status in ('active','cancelled') and period_end>now()) for update of d,i`;
    if (!server) throw new HttpError(409, "Обновите страницу и проверьте подписку и текущий VPS.");
    const [busy] = await tx`select 1 from dedicated_operations where server_id=${id} and status<>'succeeded'
      union all select 1 from dedicated_instances where server_id=${id} and id<>${current} and status not in ('released','deleted')`;
    if (busy) throw new HttpError(409, "Сначала завершите текущую задачу Dedicated.");
    const [available] =
      await tx`select 1 from settings where key='netgrid' and (value->'available') @> jsonb_build_array(${dc}::int)`;
    if (!available) throw new HttpError(409, "Локация сейчас недоступна у NetGrid.");
    const next = crypto.randomUUID();
    await tx`insert into dedicated_instances(id,server_id,dc_id,monthly_cost_cents_eur) values(${next},${id},${dc},${starterCost})`;
    await tx`insert into dedicated_operations(id,server_id,instance_id,previous_instance_id,target_location,kind,idempotency_key)
      values(${crypto.randomUUID()},${id},${next},${current},${location},'replace',${"replace:" + current})`;
    const details = { admin: admin.email, targetUserId: server.user_id, id, current, next, location };
    await tx`insert into audit_log(id,user_id,action,details) values(${crypto.randomUUID()},${admin.id},'dedicated.replace',${JSON.stringify(details)}::text::jsonb)`;
  });
}
export type Command = "retry" | "resync" | "reboot" | "sync_dns" | "issue_cert";
export async function familyAction(admin: Admin, id: string, command: Command) {
  await sql().begin(async (tx) => {
    const [server] = await tx`select * from dedicated_servers where id=${id} for update`;
    if (!server) throw new HttpError(404, "Нет сервера.");
    if (command === "retry") {
      const [job] =
        await tx`update dedicated_operations set status='queued',attempts=0,consecutive_errors=0,next_attempt_at=now(),last_error=null where id=(
 select id from dedicated_operations where server_id=${id} and status='needs_attention' and (kind<>'reinstall' or dispatched_at is null) order by created_at limit 1) returning kind`;
      if (!job) throw new HttpError(409, "Нет задач для повтора.");
      if (job.kind === "create") await tx`update dedicated_servers set status='provisioning' where id=${id} and status='error'`;
    } else if (command === "resync") {
      await tx`update dedicated_servers set config_version=config_version+1,last_resync_at=now() where id=${id}`;
    } else {
      const [job] = await tx`insert into dedicated_operations(id,server_id,instance_id,kind,idempotency_key)
 select ${crypto.randomUUID()},server_id,id,${command},${command + ":" + id + ":" + Math.floor(Date.now() / 300000)} from dedicated_instances
 where server_id=${id} and status='ready' and provider_id is not null
 and not exists(select from dedicated_operations where server_id=${id} and kind='replace' and status<>'succeeded') on conflict do nothing returning id`;
      if (!job) throw new HttpError(409, "VPS недоступен или задача уже запрошена.");
    }
    await tx`insert into audit_log(id,user_id,action,details) values(${crypto.randomUUID()},${admin.id},${"dedicated." + command},${JSON.stringify({ admin: admin.email, targetUserId: server.user_id, id })}::text::jsonb)`;
  });
}
