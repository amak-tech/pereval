import { it, expect, vi } from "vitest";
import postgres from "postgres";
import { drizzle } from "drizzle-orm/postgres-js";
import { schema, db, sql } from "../db/client";
import { env } from "../env";
import { lifecycle, runProvisioner } from "@/jobs/dedicated";
import { NetGrid, dataCenters, hostname } from "../netgrid";
import { family } from "../dedicated-access";
import { familyAction, familyOverview } from "../family-admin";

vi.mock("../db/client", async (original) => ({
  ...(await original<typeof import("../db/client")>()),
  db: vi.fn(),
  sql: vi.fn(),
}));
vi.mock("@/jobs/dedicated-install", () => ({ publicKey: () => "test", installNode: vi.fn() }));
const sync = vi.hoisted(() => vi.fn());
vi.mock("../cloudflare", async (original) => ({
  ...await original<typeof import("../cloudflare")>(),
  Cloudflare: class {
    sync = sync;
  },
  serverHost: (slug: string) => slug + ".example.org",
}));
vi.mock("../mail", () => ({ enqueueAdminMail: vi.fn(), enqueueMail: vi.fn() }));
it.skipIf(!process.env.DEDICATED_TEST_DATABASE_URL)(
  "recovers an ambiguous order without rebuying, retains then purges an expired account",
  async () => {
    const client = postgres(process.env.DEDICATED_TEST_DATABASE_URL!, { max: 1 });
    const before = { ...env() },
      domain = family.domain,
      stop = new Error("rollback");
    const provider = new NetGrid(vi.fn());
    const list = vi.spyOn(provider, "list").mockResolvedValue([]);
    vi.spyOn(provider, "locations").mockResolvedValue([42]);
    vi.spyOn(provider, "balance").mockResolvedValue(2980);
    const order = vi.spyOn(provider, "order").mockRejectedValue(Error("timeout"));
    const pilotServer = async () => (await familyOverview()).servers.find((server) => server.id === "pilot");
    try {
      Object.assign(env(), { DEDICATED_AUTOMATION: "1", LAVA_MOCK: "0" });
      family.domain = "example.org";
      dataCenters.test = 42;
      await client
        .begin(async (tx) => {
          vi.mocked(sql).mockReturnValue(
            Object.assign(tx, { begin: tx.savepoint, options: client.options }) as unknown as ReturnType<typeof sql>,
          );
          vi.mocked(db).mockReturnValue(drizzle(tx as unknown as ReturnType<typeof postgres>, { schema }));
          await tx`insert into users(id,email) values('pilot','pilot@example.org')`;
          await tx`insert into subscriptions(id,user_id,plan,status,period_end) values('pilot','pilot','dedicated_family','active',now()+interval '2 days')`;
          await tx`insert into dedicated_servers(id,user_id,slug,status,location) values('pilot','pilot','pilot','provisioning','test')`;
          await tx`insert into dedicated_operations(id,kind,server_id,idempotency_key) values('pilot','create','pilot','pilot')`;
          await lifecycle();
          await lifecycle();
          expect(await tx`select * from mail_outbox where "to"='pilot@example.org'`).toHaveLength(1);
          await runProvisioner(provider);
          expect(order).toHaveBeenCalledTimes(1);
          const [i] = await tx`select * from dedicated_instances where server_id='pilot'`;
          expect(i?.provider_hostname).toBe(hostname("pilot", i!.id));
          expect((await pilotServer())?.provider_hostname).toBe(i!.provider_hostname);
          expect(i?.order_sent_at).toBeTruthy();
          await tx`update dedicated_operations set next_attempt_at=now()-interval '1 minute' where id='pilot'`;
          await runProvisioner(provider);
          expect(order).toHaveBeenCalledTimes(1);
          expect((await pilotServer())?.operation).toBe("needs_attention");
          await familyAction({ id: null, email: "test@example.org" }, "pilot", "retry");
          list.mockResolvedValue([
            {
              hostname: hostname("pilot", i!.id),
              id: "123",
              dc_id: 42,
              auto_renew: true,
              status: "active",
              monthly_price: 298,
              ip: "1.1.1.1",
              paid_until: new Date(Date.now() + 86400000).toISOString(),
            },
          ]);
          await runProvisioner(provider);
          expect(order).toHaveBeenCalledTimes(1);
          expect((await tx`select status from dedicated_instances where server_id='pilot'`)[0]?.status).toBe("booting");
          await tx`update subscriptions set status='expired' where id='pilot'`;
          await lifecycle();
          expect((await tx`select status from dedicated_servers where id='pilot'`)[0]?.status).toBe("expired");
          expect(await tx`select * from dedicated_operations where kind='retire'`).toHaveLength(0);
          await lifecycle();
          expect(await tx`select * from dedicated_operations where kind='release'`).toHaveLength(1);
          expect(await tx`select * from dedicated_operations where kind='renew'`).toHaveLength(0);
          await runProvisioner(provider);
          expect(sync).toHaveBeenCalledWith("pilot.example.org", "pilot", "1.1.1.1", true);
          expect((await tx`select status from dedicated_instances where server_id='pilot'`)[0]?.status).toBe("released");
          expect(await tx`select * from settings where key='dedicated-released:123'`).toHaveLength(1);
          await tx`update dedicated_servers set retain_until=now()-interval '1 day' where id='pilot'`;
          await lifecycle();
          expect(await tx`select * from dedicated_servers where id='pilot'`).toHaveLength(0);
          throw stop;
        })
        .catch((e) => {
          if (e !== stop) throw e;
        });
    } finally {
      Object.assign(env(), before);
      family.domain = domain;
      delete dataCenters.test;
      await client.end();
    }
  },
);
