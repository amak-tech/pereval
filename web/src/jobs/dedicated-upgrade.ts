import { setTimeout as sleep } from "node:timers/promises";
import { serverHost } from "@/lib/cloudflare";
import { sha256Hex } from "@/lib/crypto";
import { sql } from "@/lib/db/client";
import { dedicatedChecksEnabled } from "@/lib/dedicated-access";
import { checkEndpoint } from "./dedicated";
import { upgradeDedicated } from "./dedicated-install";

async function inventory(targetHash?: string) {
  const rows = await sql()`select i.id,d.slug,host(i.ip) ip,i.external,i.host_fingerprint,i.software_version,
    (n.enabled and n.kind='dedicated' and n.tenant_user_id=d.user_id and n.ip=host(i.ip)
      and n.last_health->>'instance'=i.id and n.last_health->>'state'='applied'
      and n.last_health->>'software'=i.software_version
      and n.last_seen_at>now()-interval '3 minutes'
      and (n.last_health->>'at')::timestamptz>now()-interval '3 minutes') as healthy,
    (i.ru_check_at is not null or exists(select from dedicated_operations o
      where o.server_id=i.server_id and o.status in ('queued','running','retry_wait')
      and o.kind in ('release','replace','reboot','reinstall'))) as busy
    from dedicated_instances i join dedicated_servers d on d.id=i.server_id
    left join nodes n on i.node_id=n.id where i.status='ready' order by i.created_at,i.id`;
  if (targetHash === undefined) return rows;
  const selected = rows.filter(n => sha256Hex(n.slug + ":" + n.ip) === targetHash);
  if (selected.length !== 1) throw Error("Не найден единственный готовый VPS по хешу.");
  return selected;
}

async function verifyEndpoint(id: string, slug: string, ip: string) {
  const [cert] = await sql()`select c.fullchain from dedicated_instances i
    join dedicated_certificates c on c.server_id=i.server_id
    where i.id=${id} and i.status='ready' and host(i.ip)=${ip} and c.applied_at is not null`;
  if (!cert) throw Error("Нет подтверждённого сертификата Dedicated.");
  try {
    await checkEndpoint(serverHost(slug), ip, cert.fullchain, false);
  } catch {
    throw Error("Не удалось подтвердить сертификат, DoH с HTTP/2 или DoT. Обновление остановлено.");
  }
}

// Only counts and software versions go to public Actions logs.
export async function maintainDedicated(apply: boolean, targetHash?: string) {
  const initial = await inventory(targetHash);
  const version = "dedicated-8";
  console.log("Dedicated: total=%d healthy=%d legacy=%d v8=%d busy=%d pinned=%d checks=%s",
    initial.length, initial.filter(n => n.healthy).length, initial.filter(n => n.software_version !== version).length,
    initial.filter(n => n.software_version === version).length, initial.filter(n => n.busy).length,
    initial.filter(n => n.host_fingerprint).length, dedicatedChecksEnabled());
  if (!apply) return;
  if (!initial.length) throw Error("Нет действующих Dedicated.");
  for (const [index, original] of initial.entries()) {
    const target = (await inventory(targetHash)).find(n => n.id === original.id);
    console.log("Dedicated %d/%d", index + 1, initial.length);
    if (!target?.healthy || !target.host_fingerprint || target.host_fingerprint !== original.host_fingerprint ||
        target.ip !== original.ip || target.external !== original.external)
      throw Error("Изменился экземпляр или нет свежего подтверждения конфигурации.");
    if (target.software_version === version) {
      await verifyEndpoint(target.id, target.slug, target.ip);
      continue;
    }
    if (!["dedicated-5", "dedicated-6", "dedicated-7"].includes(target.software_version) || target.busy) throw Error("Неподходящая версия или выполняется другая задача.");
    await sql()`insert into audit_log(id,action,details) values(${crypto.randomUUID()},'dedicated.upgrade',
      ${JSON.stringify({ instance: target.id, version })}::text::jsonb)`;
    await upgradeDedicated(target.ip, target.id, target.host_fingerprint, target.external);
    let confirmed = false;
    for (let attempt = 0; attempt < 30; attempt++) {
      const after = (await inventory(targetHash)).find(n => n.id === target.id);
      if (after?.healthy && after.software_version === version && after.ip === target.ip) {
        confirmed = true;
        break;
      }
      await sleep(2000);
    }
    if (!confirmed) throw Error("Нет подтверждения dedicated-8 от ноды. Обновление остановлено.");
    await verifyEndpoint(target.id, target.slug, target.ip);
    console.log("dedicated-8 applied, h2 and DoT verified");
  }
  const done = await inventory(targetHash);
  if (done.length !== initial.length || !done.every(n => n.healthy && n.software_version === version))
    throw Error("Проверьте состав и связь Dedicated.");
  console.log("Dedicated: %d/%d dedicated-8 applied, healthy, h2 and DoT verified", done.length, initial.length);
}
