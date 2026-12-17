import { sql, type schema } from "@/lib/db/client";
import { generateSecret } from "@/lib/crypto";
import { seal, unseal } from "@/lib/dedicated-access";
import { isPublicIPv4 } from "@/lib/ip";
import type { NetGrid } from "@/lib/netgrid";
import { bootstrapSSH, publicKey } from "./dedicated-install";
import { Review } from "./dedicated-replacement";

type Operation = typeof schema.dedicatedOperations.$inferSelect;

export async function reinstallPrevious(job: Operation, provider: NetGrid) {
  const instance = job.instanceId;
  if (!instance) throw new Review("Нет прежнего VPS");
  const [old] = await sql()`select i.provider_id,i.provider_hostname,i.dc_id,host(i.ip) ip,i.host_fingerprint,i.bootstrap_secret
    from dedicated_instances i join nodes n on n.id=i.node_id
    join dedicated_operations o on o.server_id=i.server_id and o.previous_instance_id=i.id
    join dedicated_instances successor on successor.id=o.instance_id and successor.server_id=i.server_id
    where i.id=${job.instanceId} and i.server_id=${job.serverId} and i.status='released'
    and n.kind='dedicated' and not n.enabled and n.tenant_user_id is null
    and o.kind='replace' and o.status='succeeded' and o.dispatched_at is not null
    and not i.external and (successor.external or successor.provider_id<>i.provider_id) and successor.ip<>i.ip
    and not exists(select from nodes where ip=host(i.ip) and enabled)
    and not exists(select from dedicated_instances where ip=i.ip and status not in ('released','deleted'))`;
  if (!old?.provider_id || !old.ip || !isPublicIPv4(old.ip) || !old.provider_hostname || !old.host_fingerprint)
    throw new Review("Проверьте отвязку и отпечаток SSH старого VPS");
  if (job.dispatchedAt && !old.bootstrap_secret)
    throw new Review("Запрос переустановки уже отправлялся. Проверьте результат в NetGrid.");
  const v = await provider.get(old.provider_id);
  if (
    v.id !== old.provider_id ||
    v.hostname !== old.provider_hostname ||
    v.ip !== old.ip ||
    v.dc_id !== old.dc_id ||
    !v.auto_renew
  )
    throw new Review("Проверьте старый VPS и автопродление в NetGrid");

  const purpose = "reinstall:" + job.id;
  if (job.dispatchedAt) {
    // Only a confirmed reinstall has a sealed credential for this exact operation.
    if (v.status !== "active") return false;
    const { password, previous } = JSON.parse(unseal(instance, purpose, old.bootstrap_secret));
    const pinned = old.host_fingerprint !== previous;
    if (v.ssh_host_key_sha256 === previous) return false;
    if (pinned && v.ssh_host_key_sha256 && v.ssh_host_key_sha256 !== old.host_fingerprint)
      throw new Review("Изменился ключ SSH после переустановки VPS " + v.id);

    // NetGrid may report Active while the old OS still accepts our key.
    // Verify and persist the fresh host key before allowing authentication.
    const pin = async (actual: string) => {
      if (actual === previous || (v.ssh_host_key_sha256 && actual !== v.ssh_host_key_sha256))
        throw Error("Ожидается новый ключ SSH");
      const [bound] = await sql()`update dedicated_instances i set host_fingerprint=${actual}
        where i.id=${instance} and i.server_id=${job.serverId} and i.status='released' and not i.external
        and i.host_fingerprint=${previous} and i.provider_id=${v.id} and host(i.ip)=${old.ip}
        and exists(select from dedicated_operations where id=${job.id} and instance_id=i.id
          and status='running' and attempts=${job.attempts} and dispatched_at is not null)
        returning id`;
      if (!bound) throw Error("Изменилась привязка VPS");
    };
    await bootstrapSSH(old.ip, pinned ? old.host_fingerprint : pin, password);
    return true;
  }

  if (v.status !== "active" || (v.ssh_host_key_sha256 && v.ssh_host_key_sha256 !== old.host_fingerprint))
    throw new Review("Проверьте состояние и ключ SSH старого VPS " + v.id);
  try {
    publicKey();
  } catch {
    throw new Review("Перед переустановкой проверьте SSH-ключ Dedicated на CP.");
  }
  const password = generateSecret(24);
  const credential = seal(instance, purpose, JSON.stringify({ password, previous: old.host_fingerprint }));
  const [reserved] = await sql()`update dedicated_operations set dispatched_at=now()
    where id=${job.id} and kind='reinstall' and status='running' and dispatched_at is null
    and attempts=${job.attempts} and instance_id=${job.instanceId}
    and exists(select from dedicated_instances i join nodes n on n.id=i.node_id
      where i.id=${instance} and i.server_id=${job.serverId} and i.status='released' and not i.external
      and i.host_fingerprint=${old.host_fingerprint} and i.bootstrap_secret is null
      and i.provider_id=${v.id} and i.provider_hostname=${v.hostname} and host(i.ip)=${old.ip}
      and not n.enabled and n.tenant_user_id is null)
    returning id`;
  if (!reserved) throw new Review("Запрос переустановки уже зарегистрирован");
  try {
    await provider.reinstall(v.id, password);
    const record = JSON.stringify({ id: v.id, hostname: v.hostname, ip: v.ip, reinstallRequestedAt: new Date() });
    await sql().begin(async (tx) => {
      const [saved] = await tx`update dedicated_instances i set bootstrap_secret=${credential}
        where i.id=${instance} and i.server_id=${job.serverId} and i.status='released' and not i.external
        and i.host_fingerprint=${old.host_fingerprint} and i.provider_id=${v.id} and host(i.ip)=${old.ip}
        and exists(select from dedicated_operations where id=${job.id} and instance_id=i.id
          and status='running' and attempts=${job.attempts} and dispatched_at is not null)
        returning id`;
      if (!saved) throw Error("Изменилась задача переустановки");
      await tx`insert into settings(key,value) values(${"dedicated-released:" + v.id},${record}::text::jsonb)
        on conflict(key) do update set value=excluded.value,updated_at=now()`;
    });
  } catch {
    throw new Review("Проверьте результат переустановки VPS " + v.id + " в NetGrid и настройте SSH вручную. Повторная отправка отключена.");
  }
  return false;
}
