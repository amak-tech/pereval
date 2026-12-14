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
  }>("netgrid");
  const servers =
    await sql()`select d.id,d.slug,d.status,d.location,u.email,host(i.ip) ip,i.provider_id,i.provider_hostname,i.paid_until,i.auto_renew,
 c.expires_at,c.applied_at,n.last_seen_at,j.kind,j.status as operation,j.last_error,j.id as job
 from dedicated_servers d join users u on d.user_id=u.id left join dedicated_instances i on d.id=i.server_id and i.status not in ('deleted','released')
 left join dedicated_certificates c on c.server_id=d.id left join nodes n on n.id=i.node_id
 left join lateral (select * from dedicated_operations where server_id=d.id and status<>'succeeded' order by (status='needs_attention') desc,created_at limit 1) j on true order by d.created_at desc`;
  const revenue =
    await sql()`select s.currency,sum(i.amount::numeric) gross,round(sum(i.amount::numeric)*0.92,2) net from subscriptions s
 join invoices i on i.id=s.parent_contract_id where s.plan='dedicated_family' and s.status='active' and s.period_end>now() group by s.currency`;
  return { provider, servers, revenue };
}
export type Command = "retry" | "resync" | "reboot" | "sync_dns" | "issue_cert";
export async function familyAction(admin: Admin, id: string, command: Command) {
  await sql().begin(async (tx) => {
    const [server] = await tx`select * from dedicated_servers where id=${id} for update`;
    if (!server) throw new HttpError(404, "Нет сервера.");
    if (command === "retry") {
      const [job] =
        await tx`update dedicated_operations set status='queued',attempts=0,next_attempt_at=now(),last_error=null where id=(
 select id from dedicated_operations where server_id=${id} and status='needs_attention' order by created_at limit 1) returning kind`;
      if (!job) throw new HttpError(409, "Нет задач для повтора.");
      if (job.kind === "create") await tx`update dedicated_servers set status='provisioning' where id=${id} and status='error'`;
    } else if (command === "resync") {
      await tx`update dedicated_servers set config_version=config_version+1,last_resync_at=now() where id=${id}`;
    } else {
      const [job] = await tx`insert into dedicated_operations(id,server_id,instance_id,kind,idempotency_key)
 select ${crypto.randomUUID()},server_id,id,${command},${command + ":" + id + ":" + Math.floor(Date.now() / 300000)} from dedicated_instances
 where server_id=${id} and status='ready' and provider_id is not null on conflict do nothing returning id`;
      if (!job) throw new HttpError(409, "VPS недоступен или задача уже запрошена.");
    }
    await tx`insert into audit_log(id,user_id,action,details) values(${crypto.randomUUID()},${admin.id},${"dedicated." + command},${JSON.stringify({ admin: admin.email, targetUserId: server.user_id, id })}::text::jsonb)`;
  });
}
