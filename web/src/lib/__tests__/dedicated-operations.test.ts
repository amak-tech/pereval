import { renderToStaticMarkup } from "react-dom/server";
import DedicatedPage from "@/app/admin/dedicated/page";
import { adminActionSchema, runAdminAction } from "../admin-actions";
import { drizzle } from "drizzle-orm/postgres-js";
import postgres from "postgres";
import { expect, it, vi } from "vitest";
import { runProvisioner } from "@/jobs/dedicated";
import { db, schema, sql } from "../db/client";
import { family } from "../dedicated-access";
import { mutateDedicated } from "../dedicated-account";
import { env } from "../env";
import {
  canDelete,
  canRetry,
  familyAction,
  familyOverview,
  manageOperation,
  replaceDedicated,
  type DedicatedJob,
} from "../family-admin";
import { dataCenters, forecast, NetGrid } from "../netgrid";

vi.mock("../db/client", async (original) => ({
  ...(await original<typeof import("../db/client")>()),
  db: vi.fn(),
  sql: vi.fn(),
}));
vi.mock("next/navigation", () => ({ useRouter: () => ({ refresh: vi.fn() }) }));
vi.mock("../admin-auth", () => ({ requireAdminPage: vi.fn() }));
vi.mock("../mail", () => ({ enqueueAdminMail: vi.fn(), enqueueMail: vi.fn() }));

const admin = { id: null, email: "admin@example.org" };
const server = "op-test";
const location = family.locations[0]!.id;
const conflict = { status: 409 };
const remove = (job: DedicatedJob) => manageOperation(admin, server, "delete", job);
async function jobs(): Promise<DedicatedJob[]> {
  return (await familyOverview()).servers.find((d) => d.id === server)!.jobs;
}

it("does not retry one-shot operations after dispatch or remove running operations", () => {
  for (const kind of ["reboot", "issue_cert", "reinstall"]) {
    const job: DedicatedJob = {
      job: "j",
      revision: "1",
      kind,
      operation: "needs_attention",
      dispatched_at: "2026-01-01",
      phase: "released",
      instance_id: "i",
      target_provider: "123",
      target_location: null,
      last_error: null,
      unordered: false,
    };
    expect(canRetry(job)).toBe(false);
    expect(canDelete(job)).toBe(true);
    expect(canDelete({ ...job, operation: "running" })).toBe(false);
    expect(canDelete({ ...job, operation: "succeeded" })).toBe(false);
    expect(canRetry({ ...job, dispatched_at: null })).toBe(true);
  }
});

async function fixture(test: (tx: postgres.TransactionSql) => Promise<void>) {
  const client = postgres(process.env.DEDICATED_TEST_DATABASE_URL!, { max: 1 });
  const before = { ...env() },
    stop = Error("rollback");
  try {
    Object.assign(env(), { DEDICATED_AUTOMATION: "1", LAVA_MOCK: "0", NETGRID_CONTRACT_VERIFIED: "1" });
    await client.begin(async (tx) => {
      vi.mocked(sql).mockReturnValue(
        Object.assign(tx, { begin: tx.savepoint, options: client.options }) as unknown as ReturnType<typeof sql>,
      );
      vi.mocked(db).mockReturnValue(drizzle(tx as unknown as ReturnType<typeof postgres>, { schema }));
      await tx`insert into settings(key,value) values('netgrid',${JSON.stringify({ ...forecast([], 4000), at: Date.now(), orphans: [], level: "ok", dedicatedCost: 0, available: [dataCenters[location]] })}::text::jsonb)`;
      await tx`insert into users(id,email) values('op-test','op@example.org')`;
      await tx`insert into subscriptions(id,user_id,plan,status,period_end) values('op-test','op-test','dedicated_family','active',now()+interval '1 day')`;
      await tx`insert into dedicated_servers(id,user_id,slug,status,location) values('op-test','op-test','ops','ready','nl')`;
      await tx`insert into nodes(id,name,kind,ip,tenant_user_id,secret_hash) values('op-test','ops','dedicated','1.1.1.1','op-test','hash')`;
      await tx`insert into dedicated_instances(id,server_id,node_id,provider_id,provider_hostname,ip,dc_id,status,monthly_cost_cents_eur)
        values('live','op-test','op-test','111','ops','1.1.1.1',42,'ready',298)`;
      await test(tx);
      throw stop;
    });
  } catch (e) {
    if (e !== stop) throw e;
  } finally {
    Object.assign(env(), before);
    await client.end();
  }
}

it("rejects a negative NetGrid reboot receipt even with HTTP 200", async () => {
  const before = { ...env() };
  try {
    Object.assign(env(), { NETGRID_CONTRACT_VERIFIED: "1", NETGRID_API_KEY: "fake" });
    const provider = new NetGrid(vi.fn().mockResolvedValue(Response.json({ ok: false })));
    await expect(provider.reboot("111")).rejects.toThrow("не подтвердил");
  } finally {
    Object.assign(env(), before);
  }
});

const integration = it.skipIf(!process.env.DEDICATED_TEST_DATABASE_URL);
integration("queues one audited RU check for the displayed instance and shows its progress and report", () =>
  fixture(async (tx) => {
    const check = adminActionSchema.parse({ action: "dedicated.check", id: server, current: "live" });
    const page = async () => renderToStaticMarkup(await DedicatedPage());
    const label = "Проверить DNS и прокси из РФ";
    expect(await page()).toContain(label);
    await expect(runAdminAction(admin, { action: "dedicated.check", id: server, current: "old" })).rejects.toMatchObject(conflict);
    env().DEDICATED_AUTOMATION = "0";
    expect(await page()).not.toContain(label);
    await expect(runAdminAction(admin, check)).rejects.toMatchObject(conflict);
    env().DEDICATED_AUTOMATION = "1";
    await tx`update dedicated_instances set software_version='dedicated-6' where id='live'`;
    await runAdminAction(admin, check);
    await expect(runAdminAction(admin, check)).rejects.toMatchObject(conflict);
    const pending = await page();
    expect(pending).not.toContain(label);
    expect(pending).toContain("Идёт проверка DNS и прокси");
    expect(await tx`select id from dedicated_instances where ru_check_at is not null`).toEqual([{ id: "live" }]);
    expect(await tx`select details from audit_log where action='dedicated.check'`).toMatchObject([
      { details: { id: server, current: "live", admin: admin.email, ip: "1.1.1.1" } },
    ]);
    expect(await jobs()).toEqual([]);
    await tx`update dedicated_instances set ru_check_at=null where id='live'`;
    await tx`insert into settings(key,value) values('dedicated-ru:live','{"status":"ok","report":"HTTPS/443 · 9/9","ip":"1.1.1.1"}')`;
    const done = await page();
    expect(done).toContain(label);
    expect(done).toContain("Последняя проверка из РФ");
    expect(done).toContain("HTTPS/443 · 9/9");
    await runAdminAction(admin, check);
  }),
);

integration("unblocks replacement after a lost reboot receipt without re-dispatching or deleting the VPS", () =>
  fixture(async (tx) => {
    const provider = new NetGrid(vi.fn());
    vi.spyOn(provider, "get").mockResolvedValue({
      id: "111",
      hostname: "ops",
      ip: "1.1.1.1",
      status: "active",
      dc_id: 42,
      auto_renew: true,
      monthly_price: 298,
      paid_until: new Date(Date.now() + 86400000).toISOString(),
    });
    const reboot = vi.spyOn(provider, "reboot").mockRejectedValue(Error("lost receipt"));
    await familyAction(admin, server, "reboot");
    await runProvisioner(provider);
    const [job] = await jobs();
    expect(job).toMatchObject({ kind: "reboot", operation: "needs_attention", dispatched_at: expect.any(String) });
    await tx`update dedicated_operations set created_at=now()-interval '1 hour',dispatched_at=now()-interval '1 hour' where id=${job!.job}`;
    const [stuck] = await jobs();
    await expect(familyAction(admin, server, "reboot")).rejects.toMatchObject(conflict);
    await expect(mutateDedicated(server, { action: "reboot" })).rejects.toMatchObject(conflict);
    await expect(manageOperation(admin, server, "retry", stuck!)).rejects.toMatchObject(conflict);
    await expect(replaceDedicated(admin, server, "live", location)).rejects.toMatchObject(conflict);
    const page = renderToStaticMarkup(await DedicatedPage());
    expect(page).toContain("Удалить задачу");
    expect(page).not.toContain("Повторить");
    expect(page).not.toContain("Заменить сервер");
    const action = { action: "dedicated.operation", command: "delete", id: server, job: stuck!.job };
    expect(adminActionSchema.safeParse(action).success).toBe(false);
    await runAdminAction(admin, adminActionSchema.parse({ ...action, revision: stuck!.revision }));
    const after = renderToStaticMarkup(await DedicatedPage());
    expect(after).toContain("Заменить сервер");
    expect(after).not.toContain("Удалить задачу");
    await expect(remove(stuck!)).rejects.toMatchObject(conflict);
    await runProvisioner(provider);
    expect(reboot).toHaveBeenCalledTimes(1);
    expect(await jobs()).toEqual([]);
    expect(await tx`select status from dedicated_operations where id=${job!.job} and dispatched_at is not null`).toEqual([
      { status: "cancelled" },
    ]);
    expect(await tx`select details from audit_log where action='dedicated.operation.delete'`).toMatchObject([
      { details: { job: job!.job, kind: "reboot", admin: admin.email } },
    ]);
    await replaceDedicated(admin, server, "live", location);
    expect(await jobs()).toMatchObject([{ kind: "replace" }]);
    expect(await tx`select provider_id from dedicated_instances where status='ready'`).toEqual([{ provider_id: "111" }]);
  }),
);

integration("targets the selected task, rejects stale, running and foreign tasks, and leaves other tasks intact", () =>
  fixture(async (tx) => {
    await familyAction(admin, server, "issue_cert");
    await familyAction(admin, server, "sync_dns");
    await tx`update dedicated_operations set status='needs_attention', dispatched_at=case when kind='issue_cert' then now() end`;
    const tasks = await jobs();
    expect(tasks).toHaveLength(2);
    const page = renderToStaticMarkup(await DedicatedPage());
    expect(page.match(/Удалить задачу/g)).toHaveLength(2);
    expect(page.match(/Повторить/g)).toHaveLength(1);
    const cert = tasks.find((j) => j.kind === "issue_cert")!;
    const dns = tasks.find((j) => j.kind === "sync_dns")!;
    await expect(familyAction(admin, server, "retry")).rejects.toMatchObject(conflict);
    await expect(manageOperation(admin, server, "retry", cert)).rejects.toMatchObject(conflict);
    await expect(remove({ ...cert, revision: "0" })).rejects.toMatchObject(conflict);
    await tx`insert into users(id,email) values('other','other@example.org')`;
    await tx`insert into dedicated_servers(id,user_id,slug,status,location) values('other','other','other','ready','nl')`;
    await expect(manageOperation(admin, "other", "delete", cert)).rejects.toMatchObject(conflict);
    await manageOperation(admin, server, "retry", dns);
    await expect(remove(dns)).rejects.toMatchObject(conflict);
    await remove(cert);
    expect(await jobs()).toMatchObject([{ kind: "sync_dns", operation: "queued" }]);
    await tx`update dedicated_operations set status='running' where id=${dns.job}`;
    await expect(remove((await jobs())[0]!)).rejects.toMatchObject(conflict);
    await tx`update dedicated_operations set status='retry_wait' where id=${dns.job}`;
    await remove((await jobs())[0]!);
    expect(await jobs()).toEqual([]);
  }),
);

integration("allows another replacement after cancelling a reservation, protects possible paid orders", () =>
  fixture(async (tx) => {
    const replace = () => replaceDedicated(admin, server, "live", location);
    await replace();
    await remove((await jobs())[0]!);
    expect(await tx`select id from dedicated_instances where status<>'deleted'`).toEqual([{ id: "live" }]);
    await replace();
    const [next] = await jobs();
    await tx`update dedicated_instances set order_sent_at=now() where id=${next!.instance_id}`;
    await expect(remove(next!)).rejects.toMatchObject(conflict);
    await expect(replace()).rejects.toMatchObject(conflict);
    expect(await jobs()).toHaveLength(1);
  }),
);

integration("returns an unsubmitted initial order to country selection", () =>
  fixture(async (tx) => {
    await tx`update dedicated_instances set status='released' where id='live'`;
    await tx`update dedicated_servers set status='pending',location='' where id='op-test'`;
    await mutateDedicated(server, { action: "create", location });
    await remove((await jobs())[0]!);
    expect(await tx`select status,location from dedicated_servers where id='op-test'`).toEqual([
      { status: "pending", location: "" },
    ]);
    await mutateDedicated(server, { action: "create", location });
    expect(await jobs()).toMatchObject([{ kind: "create", operation: "queued" }]);
  }),
);

integration("offers an IP-only replacement independently of NetGrid, protects the current instance", () =>
  fixture(async () => {
    env().NETGRID_CONTRACT_VERIFIED = "0";
    const html = renderToStaticMarkup(await DedicatedPage());
    expect(html).toContain("Заменить сервер по IP");
    const action = { action: "dedicated.external", id: server, current: "live", ip: "8.8.8.8" };
    await expect(runAdminAction(admin, adminActionSchema.parse({...action,current:"stale"}))).rejects.toMatchObject(conflict);
    await runAdminAction(admin,adminActionSchema.parse(action));
    const pending = renderToStaticMarkup(await DedicatedPage());
    expect(pending).toContain("8.8.8.8");
    expect(pending).toContain("1.1.1.1");
    expect(pending).not.toContain("Заменить сервер по IP");
    await remove((await jobs())[0]!);
    expect((await familyOverview()).servers[0]).toMatchObject({ip:"1.1.1.1", replaceable:true});
  }),
);
