import { randomUUID } from "node:crypto";
import { sql } from "@/lib/db/client";
import { notify, waitForVersionChange } from "@/lib/bus";
import { getSetting } from "@/lib/settings";

const supportsDedicatedWatch = (version: string | null) => version === "dedicated-7" || version === "dedicated-8";
const channel = "pereval_probe";
const key = (nodeId: string) => "blockwatch:probe:" + nodeId;
const lifetime = 60_000;
type Phase = "opening" | "open" | "closing" | "closed";
type DedicatedBinding = { ip: string; instance: string };
type Window = { id: string; phase: Phase; until: number; dedicated?: DedicatedBinding };

// A registration alone is insufficient. Verify the current tenant, address,
// applied software and subscription again when the long poll returns.
async function dedicatedBinding(nodeId: string, ip: string, secretHash?: string) {
  const [row] = await sql()`select i.id, i.software_version
    from nodes n join dedicated_instances i on i.node_id=n.id
    join dedicated_servers s on s.id=i.server_id and s.user_id=n.tenant_user_id
    where n.id=${nodeId} and n.kind='dedicated' and n.enabled and n.ip=${ip}
      and (${secretHash ?? null}::text is null or n.secret_hash=${secretHash ?? null})
      and host(i.ip)=n.ip and i.status='ready' and s.status='ready'
      and n.last_health->>'state'='applied' and n.last_health->>'instance'=i.id
      and n.last_health->>'software'=i.software_version
      and exists (select 1 from subscriptions sub where sub.user_id=s.user_id
        and sub.plan='dedicated_family' and sub.status in ('active','cancelled') and sub.period_end>now())`;
  return row;
}

export async function canOpenDedicatedProbe(nodeId: string, id: string, secretHash: string) {
  const w = await current(nodeId);
  if (!w?.dedicated || w.id !== id || !["opening", "open"].includes(w.phase)) return false;
  const row = await dedicatedBinding(nodeId, w.dedicated.ip, secretHash);
  return row?.id === w.dedicated.instance && supportsDedicatedWatch(row.software_version);
}

async function current(nodeId: string) {
  const w = await getSetting<Window>(key(nodeId));
  return w && typeof w.id === "string" && w.until > Date.now() ? w : null;
}

// A node can see only its own command. Neither a destination nor a port is configurable.
export async function nextProbeCommand(nodeId: string, active: string) {
  const command = async () => {
    const w = await current(nodeId);
    if (!w || w.phase === "closed") return "";
    return w.phase === "closing" ? "close:" + w.id : w.id;
  };
  await waitForVersionChange(channel, active, command, 20_000);
  const w = await current(nodeId);
  if (!w || w.phase === "closed") return { id: "", until: 0 };
  return { id: w.id, until: w.phase === "closing" ? 0 : w.until };
}

// Compare both the ID and the phase. A delayed ACK/cleanup from a previous
// measurement must never affect the next window for the same worker.
async function transition(nodeId: string, id: string, from: Phase[], phase: Phase) {
  const rows = await sql()`
    update settings set value=jsonb_set(value, '{phase}', to_jsonb(${phase}::text)), updated_at=now()
    where key=${key(nodeId)} and value->>'id'=${id}
      and value->>'phase' in ${sql()(from)} and (value->>'until')::bigint > ${Date.now()}
    returning key`;
  if (rows.length) await notify(channel);
  return !!rows.length;
}

export function acknowledgeProbe(nodeId: string, id: string, phase: "open" | "closed") {
  return transition(nodeId, id, [phase === "open" ? "opening" : "closing", phase], phase);
}

async function waitForAck(nodeId: string, id: string, phase: "opening" | "closing") {
  return waitForVersionChange(channel, phase, async () => {
    const w = await current(nodeId);
    return w?.id === id ? w.phase : "expired";
  }, phase === "opening" ? 8_000 : 6_000);
}

export type WindowResult<T> = { result?: T; error?: string; closed?: boolean };

export async function withProbeWindow<T>(nodeId: string, measure: (deadline: number) => Promise<T>, dedicatedIp?: string): Promise<WindowResult<T>> {
  let dedicated: DedicatedBinding | undefined;
  if (dedicatedIp) {
    const row = await dedicatedBinding(nodeId, dedicatedIp);
    if (!row) return { error: "Нет готового Dedicated с действующей подпиской и подтверждённой конфигурацией" };
    if (!supportsDedicatedWatch(row.software_version)) return { error: "Для HTTPS в blockwatch требуется dedicated-7 или dedicated-8" };
    dedicated = { ip: dedicatedIp, instance: row.id };
  }
  const id = randomUUID();
  const until = Date.now() + lifetime;
  const [created] = await sql()`
    insert into settings (key, value, updated_at)
    values (${key(nodeId)}, ${JSON.stringify({ id, until, phase: "opening", dedicated })}::text::jsonb, now())
    on conflict (key) do update set value=excluded.value, updated_at=now()
      where settings.value->>'phase'='closed' or coalesce((settings.value->>'until')::bigint, 0) <= ${Date.now()}
    returning key`;
  if (!created) return { error: "На узле уже идёт проверка" };
  const out: WindowResult<T> = {};
  try {
    await notify(channel);
    if (await waitForAck(nodeId, id, "opening") !== "open") {
      out.error = "Узел не подтвердил открытие HTTPS для проверки из РФ";
    } else {
      const result = await measure(until - 2_000);
      if (Date.now() >= until - 2_000) out.error = "Истекло время проверки HTTPS";
      else out.result = result;
    }
  } finally {
    const closing = await transition(nodeId, id, ["opening", "open"], "closing");
    out.closed = closing && await waitForAck(nodeId, id, "closing") === "closed";
    if (!out.closed) out.error ??= "Нет подтверждения закрытия HTTPS, действует таймер узла";
  }
  return out;
}
