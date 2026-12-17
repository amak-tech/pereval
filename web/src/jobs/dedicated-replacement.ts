import { sql, type schema } from "@/lib/db/client";
import { Cloudflare, serverHost } from "@/lib/cloudflare";
import { externalLocation } from "@/lib/dedicated-external";
import { env } from "@/lib/env";
import { dataCenters, type NetGrid } from "@/lib/netgrid";

type Operation = typeof schema.dedicatedOperations.$inferSelect;
export class Review extends Error {}

// A replacement keeps the same server, owner, slug, certificate and profile IDs.
// Only the incumbent may be ready until the candidate passes the endpoint checks.
export async function checkReplacement(job: Operation) {
  if (!job.targetLocation || !job.previousInstanceId || !job.instanceId) throw new Review("Не указана пара VPS для замены");
  const [pair] = await sql()`select host(old.ip) as old_ip, candidate.dc_id,candidate.external
    from dedicated_instances old join dedicated_instances candidate on candidate.server_id=old.server_id
    join dedicated_servers d on d.id=old.server_id
    join nodes n on n.id=old.node_id and n.kind='dedicated' and n.tenant_user_id=d.user_id
    where old.server_id=${job.serverId} and old.id=${job.previousInstanceId} and old.status='ready'
    and candidate.id=${job.instanceId} and candidate.id<>old.id
    and candidate.status in ('ordering','booting','installing','verifying')`;
  if (!pair || (pair.external ? job.targetLocation !== externalLocation : pair.dc_id !== dataCenters[job.targetLocation]))
    throw new Review("Проверьте локацию и привязку VPS");
  return pair.old_ip as string;
}

export async function publishReplacement(job: Operation, host: string, ip: string) {
  // Persist intent first. Both A records can be reconciled after a partial Cloudflare write.
  const [running] = await sql()`update dedicated_operations set dispatched_at=coalesce(dispatched_at,now())
    where id=${job.id} and status='running' and attempts=${job.attempts} returning id`;
  if (!running) throw new Review("Задача замены уже остановлена");
  try {
    await new Cloudflare().sync(host, job.serverId, ip);
  } catch {
    throw new Review("Не удалось переключить оба DNS-имени. Проверьте записи Cloudflare.");
  }
}

export async function restorePreviousDns(job: Operation) {
  const [current] = await sql()`select d.slug,host(i.ip) ip from dedicated_servers d
    join dedicated_instances i on d.id=i.server_id and i.status='ready'
    join dedicated_operations o on o.server_id=d.id and o.previous_instance_id=i.id
    where o.id=${job.id} and o.status='running' and o.attempts=${job.attempts} and o.dispatched_at is not null`;
  if (!current) return;
  await new Cloudflare().sync(serverHost(current.slug), job.serverId, current.ip);
  await sql()`update dedicated_operations set dispatched_at=null where id=${job.id} and status='running' and attempts=${job.attempts}`;
}

export async function completeReplacement(job: Operation, version: number) {
  await sql().begin(async (tx) => {
    const [pair] =
      await tx`select old.id as old_id,old.node_id,old.provider_id,old.external as old_external,host(old.ip) as old_ip,
        candidate.id as new_id,host(candidate.ip) as new_ip,u.email
      from dedicated_servers d join users u on u.id=d.user_id
      join dedicated_operations o on o.server_id=d.id
      join dedicated_instances old on old.server_id=d.id and old.id=o.previous_instance_id
      join dedicated_instances candidate on candidate.server_id=d.id and candidate.id=o.instance_id
      join nodes n on n.id=candidate.node_id and n.enabled and n.tenant_user_id=d.user_id
      where d.id=${job.serverId} and d.status='ready' and d.config_version=${version}
      and o.id=${job.id} and o.kind='replace' and o.status='running' and o.attempts=${job.attempts}
      and o.previous_instance_id=${job.previousInstanceId} and o.instance_id=${job.instanceId}
      and o.target_location=${job.targetLocation} and o.dispatched_at is not null and old.status='ready' and candidate.status='verifying'
      and old.ip<>candidate.ip and (old.external or candidate.external or old.provider_id<>candidate.provider_id)
      and n.last_health->>'state'='applied' and n.last_health->>'configVersion'=${String(version)}
      and exists(select from subscriptions where user_id=d.user_id and plan='dedicated_family'
        and status in ('active','cancelled') and period_end>now())
      for update of d,o,old,candidate`;
    if (!pair) throw Error("Изменилась конфигурация или подписка");
    const [detached] = await tx`update nodes set enabled=false,tenant_user_id=null,last_health=null
      where id=${pair.node_id} and kind='dedicated'
      and tenant_user_id=(select user_id from dedicated_servers where id=${job.serverId}) returning id`;
    if (!detached) throw new Review("Изменилась привязка старого VPS");
    await tx`update dedicated_instances set status='released',bootstrap_secret=null where id=${pair.old_id}`;
    await tx`update dedicated_instances set status='ready',bootstrap_secret=null,ru_check_at=now() where id=${pair.new_id}`;
    await tx`update dedicated_servers set location=${job.targetLocation} where id=${job.serverId}`;
    await tx`update dedicated_operations set status='succeeded',lease_until=null,last_error=null where id=${job.id}`;
    // Never run the normal release handler here: it deletes the shared certificate.
    if (!pair.old_external)
      await tx`insert into dedicated_operations(id,server_id,instance_id,kind,idempotency_key)
      values(${crypto.randomUUID()},${job.serverId},${pair.old_id},'reinstall',${"reinstall:" + pair.old_id})`;
    else if (env().ADMIN_EMAIL)
      await tx`insert into mail_outbox(id,"to",subject,text)
      values(${crypto.randomUUID()},${env().ADMIN_EMAIL},'Dedicated · прежний внешний VPS отвязан',
        ${"Переустановите ОС вручную у хостера перед повторным использованием " + pair.old_ip + ". Аренда продолжается."})`;
    const text = `Ваш Dedicated заменён. Если вы указывали DNS вручную, замените ${pair.old_ip} на ${pair.new_ip}. Адреса DoH и DoT, профили и привязки сохранены. ${env().PUBLIC_ORIGIN}/account/dedicated`;
    await tx`insert into mail_outbox(id,"to",subject,text) values(${crypto.randomUUID()},${pair.email},'Dedicated · новый IP сервера',${text})`;
  });
}

export async function reinstallPrevious(job: Operation, provider: NetGrid) {
  if (job.dispatchedAt) throw new Review("Запрос переустановки уже отправлялся. Проверьте результат в NetGrid.");
  const [old] = await sql()`select i.provider_id,i.provider_hostname,i.dc_id,host(i.ip) ip
    from dedicated_instances i join nodes n on n.id=i.node_id
    join dedicated_operations o on o.server_id=i.server_id and o.previous_instance_id=i.id
    join dedicated_instances successor on successor.id=o.instance_id and successor.server_id=i.server_id
    where i.id=${job.instanceId} and i.server_id=${job.serverId} and i.status='released'
    and n.kind='dedicated' and not n.enabled and n.tenant_user_id is null
    and o.kind='replace' and o.status='succeeded' and o.dispatched_at is not null
    and not i.external and (successor.external or successor.provider_id<>i.provider_id) and successor.ip<>i.ip
    and not exists(select from nodes where ip=host(i.ip) and enabled)
    and not exists(select from dedicated_instances where ip=i.ip and status not in ('released','deleted'))`;
  if (!old?.provider_id || !old.ip || !old.provider_hostname) throw new Review("Проверьте отвязку старого VPS");
  const v = await provider.get(old.provider_id);
  if (
    v.id !== old.provider_id ||
    v.hostname !== old.provider_hostname ||
    v.ip !== old.ip ||
    v.dc_id !== old.dc_id ||
    v.status !== "active" ||
    !v.auto_renew
  )
    throw new Review("Перед переустановкой проверьте старый VPS и автопродление в NetGrid");
  const [reserved] = await sql()`update dedicated_operations set dispatched_at=now()
    where id=${job.id} and kind='reinstall' and status='running' and dispatched_at is null
    and attempts=${job.attempts} and instance_id=${job.instanceId}
    and exists(select from dedicated_instances i join nodes n on n.id=i.node_id
      where i.id=${job.instanceId} and i.server_id=${job.serverId} and i.status='released'
      and i.provider_id=${v.id} and i.provider_hostname=${v.hostname} and host(i.ip)=${old.ip}
      and not n.enabled and n.tenant_user_id is null)
    returning id`;
  if (!reserved) throw new Review("Запрос переустановки уже зарегистрирован");
  try {
    await provider.reinstall(v.id);
    const record = JSON.stringify({ id: v.id, hostname: v.hostname, ip: v.ip, reinstallRequestedAt: new Date() });
    await sql()`insert into settings(key,value) values(${"dedicated-released:" + v.id},${record}::text::jsonb)
      on conflict(key) do update set value=excluded.value,updated_at=now()`;
  } catch {
    throw new Review("Уточните результат переустановки VPS " + v.id + " в NetGrid. Повторная отправка отключена.");
  }
  return true;
}
