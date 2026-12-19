import { randomUUID } from "node:crypto";
import { sql } from "@/lib/db/client";
import { notify, waitForVersionChange } from "@/lib/bus";
import { getSetting } from "@/lib/settings";

const channel = "pereval_probe";
const key = (nodeId: string) => "blockwatch:probe:" + nodeId;
const lifetime = 60_000;
type Phase = "opening" | "open" | "closing" | "closed";
type Window = { id: string; phase: Phase; until: number };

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

export async function withProbeWindow<T>(nodeId: string, measure: (deadline: number) => Promise<T>): Promise<WindowResult<T>> {
  const id = randomUUID();
  const until = Date.now() + lifetime;
  const [created] = await sql()`
    insert into settings (key, value, updated_at)
    values (${key(nodeId)}, jsonb_build_object('id', ${id}::text, 'until', ${until}::bigint, 'phase', 'opening'), now())
    on conflict (key) do update set value=excluded.value, updated_at=now()
      where settings.value->>'phase'='closed' or coalesce((settings.value->>'until')::bigint, 0) <= ${Date.now()}
    returning key`;
  if (!created) return { error: "На воркере уже идёт проверка" };
  const out: WindowResult<T> = {};
  try {
    await notify(channel);
    if (await waitForAck(nodeId, id, "opening") !== "open") {
      out.error = "Воркер не подтвердил открытие HTTPS для проверки из РФ";
    } else {
      const result = await measure(until - 2_000);
      if (Date.now() >= until - 2_000) out.error = "Истекло время проверки HTTPS";
      else out.result = result;
    }
  } finally {
    const closing = await transition(nodeId, id, ["opening", "open"], "closing");
    out.closed = closing && await waitForAck(nodeId, id, "closing") === "closed";
    if (!out.closed) out.error ??= "Нет подтверждения закрытия HTTPS, действует таймер воркера";
  }
  return out;
}
