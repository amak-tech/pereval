import { randomUUID } from "node:crypto";
import { drizzle } from "drizzle-orm/postgres-js";
import postgres from "postgres";
import { expect, it, vi } from "vitest";
import { GET, POST } from "@/app/api/internal/v1/node/probe/route";
import { env } from "@/lib/env";
import { hashSecret } from "@/lib/crypto";
import { withProbeWindow } from "@/lib/probe-window";
import { schema } from "@/lib/db/client";

let client: ReturnType<typeof postgres>;
vi.mock("@/lib/db/client", async original => ({
  ...(await original<typeof import("@/lib/db/client")>()),
  sql: () => client,
  db: () => drizzle(client, { schema }),
}));

it.skipIf(!process.env.DEDICATED_TEST_DATABASE_URL)("ограничивает команды воркером, не продлевает окно и закрывает при сбое", async () => {
  client = postgres(process.env.DEDICATED_TEST_DATABASE_URL!);
  const worker = randomUUID(), other = randomUUID(), dns = randomUUID();
  const key = "blockwatch:probe:" + worker;
  const url = env().PUBLIC_ORIGIN + "/api/internal/v1/node/probe";
  const poll = (active = "") => GET(new Request(url + "?active=" + active, {
    headers: { authorization: "Bearer " + worker },
  })).then(res => res.json());
  const ack = (id: string, phase: string, node = worker) => POST(new Request(url, {
    method: "POST", headers: { authorization: "Bearer " + node, origin: env().PUBLIC_ORIGIN },
    body: JSON.stringify({ id, phase }),
  })).then(res => res.status);
  try {
    for (const id of [worker, other, dns]) {
      await client`insert into nodes(id, kind, name, secret_hash)
        values (${id}, ${id === dns ? "pro_dns" : "pro_worker"}, ${id}, ${hashSecret(id)})`;
    }
    const measure = vi.fn(async () => { throw Error("measurement failed"); });
    const run = withProbeWindow(worker, measure).catch(e => e.message);
    const command = await Promise.race([poll(), run.then(e => { throw Error(String(e)); })]);
    expect(command.until).toBeGreaterThan(Date.now());
    expect(measure).not.toHaveBeenCalled();
    expect((await withProbeWindow(worker, measure)).error).toContain("уже");
    expect(await ack(command.id, "open", other)).toBe(409);
    expect(await ack(command.id, "open", dns)).toBe(403);
    expect(await ack(command.id, "closed")).toBe(409);
    expect(await ack(command.id, "open")).toBe(200);
    expect(await poll(command.id)).toEqual({ id: command.id, until: 0 });
    expect(await ack(command.id, "open")).toBe(409);
    expect(await ack(command.id, "closed")).toBe(200);
    expect(await run).toBe("measurement failed");
    expect(measure).toHaveBeenCalledTimes(1);

    const next = withProbeWindow(worker, async () => "ok");
    const fresh = await poll();
    expect(fresh.id).not.toBe(command.id);
    expect(await ack(command.id, "closed")).toBe(409);
    expect(await ack(fresh.id, "open")).toBe(200);
    expect(await poll(fresh.id)).toEqual({ id: fresh.id, until: 0 });
    expect(await ack(fresh.id, "closed")).toBe(200);
    expect(await next).toEqual({ result: "ok", closed: true });
  } finally {
    await client`delete from settings where key=${key}`;
    await client`delete from nodes where id in ${client([worker, other, dns])}`;
    await client.end({ timeout: 1 });
  }
}, 30_000);
