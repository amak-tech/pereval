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
  const pool = postgres(process.env.DEDICATED_TEST_DATABASE_URL!);
  const worker = randomUUID(), other = randomUUID(), dns = randomUUID();
  const url = env().PUBLIC_ORIGIN + "/api/internal/v1/node/probe";
  const poll = (active = "") => GET(new Request(url + "?active=" + active, {
    headers: { authorization: "Bearer " + worker },
  })).then(res => res.json());
  const ack = (id: string, phase: string, node = worker) => POST(new Request(url, {
    method: "POST", headers: { authorization: "Bearer " + node, origin: env().PUBLIC_ORIGIN },
    body: JSON.stringify({ id, phase }),
  })).then(res => res.status);
  try {
    // Keep the worker and Dedicated rows invisible to concurrent lifecycle jobs.
    // LISTEN/NOTIFY still needs a separate connection before the rollback.
    await pool.begin(async (tx) => {
      client = Object.assign(tx, {
        options: pool.options,
        listen: pool.listen,
        notify: pool.notify,
      }) as unknown as ReturnType<typeof postgres>;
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

      // The same protocol, but a Dedicated assignment must still match at ACK time.
      const ip = "192.0.2.47";
      await client`insert into users(id, email) values (${worker}, ${worker + "@example.test"})`;
      await client`insert into dedicated_servers(id,user_id,slug,location,status)
        values (${worker},${worker},${worker},'nl','ready')`;
      await client`insert into dedicated_instances(id,server_id,node_id,ip,dc_id,status,monthly_cost_cents_eur,software_version)
        values (${worker},${worker},${worker},${ip},1,'ready',298,'dedicated-6')`;
      const software = async (version: string) => {
        await client`update nodes set kind='dedicated', ip=${ip}, tenant_user_id=${worker},
          last_health=${JSON.stringify({ instance: worker, state: "applied", software: version })}::text::jsonb where id=${worker}`;
        await client`update dedicated_instances set software_version=${version} where id=${worker}`;
      };
      await software("dedicated-6");
      expect((await withProbeWindow(worker, measure, ip)).error).toContain("подпиской");
      await client`insert into subscriptions(id,user_id,plan,status,period_end)
        values (${worker},${worker},'dedicated_family','active',now()+interval '1 day')`;
      expect((await withProbeWindow(worker, measure, ip)).error).toContain("dedicated-7");
      await software("dedicated-7");
      expect((await withProbeWindow(worker, measure, "192.0.2.48")).error).toContain("Нет готового");
      const dedicated = withProbeWindow(worker, async () => "dedicated", ip);
      const open = await poll();
      expect(open.until).toBeGreaterThan(Date.now());
      await client`update dedicated_servers set status='suspended' where id=${worker}`;
      expect(await ack(open.id, "open")).toBe(409);
      await client`update dedicated_servers set status='ready' where id=${worker}`;
      await software("dedicated-8");
      expect(await ack(open.id, "open")).toBe(200);
      expect(await poll(open.id)).toEqual({ id: open.id, until: 0 });
      expect(await ack(open.id, "closed")).toBe(200);
      expect(await dedicated).toEqual({ result: "dedicated", closed: true });

      await tx.rollback();
    });
  } finally {
    await pool.end({ timeout: 1 });
  }
}, 30_000);
