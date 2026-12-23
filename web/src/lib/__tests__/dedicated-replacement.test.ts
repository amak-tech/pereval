import { X509Certificate } from "node:crypto";
import { rootCertificates } from "node:tls";
import postgres from "postgres";
import { drizzle } from "drizzle-orm/postgres-js";
import { expect, it, vi } from "vitest";
import { checkEndpoint, lifecycle, runProvisioner } from "@/jobs/dedicated";
import { db, schema, sql } from "../db/client";
import { env } from "../env";
import { family } from "../dedicated-access";
import { attachExternal, familyAction, familyOverview, manageOperation, replaceDedicated } from "../family-admin";
import { NetGrid, dataCenters, hostname } from "../netgrid";

const { sync, resolve, bootstrap, external, install, tls } = vi.hoisted(() => ({
  sync: vi.fn(),
  resolve: vi.fn(),
  bootstrap: vi.fn(),
  external: vi.fn(),
  install: vi.fn(),
  tls: vi.fn(),
}));
vi.mock("../db/client", async (original) => ({
  ...(await original<typeof import("../db/client")>()),
  db: vi.fn(),
  sql: vi.fn(),
}));
vi.mock("@/jobs/dedicated-install", () => ({ publicKey: () => "test", installNode: install, bootstrapExternalSSH: external, bootstrapSSH: bootstrap }));
vi.mock("../cloudflare", () => ({
  ChallengeTimeout: class extends Error {},
  Cloudflare: class {
    sync = sync;
  },
  serverHost: () => "pilot.example.org",
}));
vi.mock("../mail", () => ({ enqueueAdminMail: vi.fn(), enqueueMail: vi.fn() }));
vi.mock("node:dns/promises", async (original) => ({
  ...(await original<typeof import("node:dns/promises")>()),
  resolve4: resolve,
}));
vi.mock("node:tls", async (original) => ({ ...(await original<typeof import("node:tls")>()), connect: tls }));

it("rejects a matching Dedicated certificate without HTTP/2 on the DoH port", async () => {
  const chain = rootCertificates[0]!;
  tls.mockImplementation((_opts, connected) => {
    queueMicrotask(connected);
    return {
      alpnProtocol: false,
      once: vi.fn(), setTimeout: vi.fn(), destroy: vi.fn(), getPeerCertificate: () => new X509Certificate(chain),
    };
  });
  try {
    await expect(checkEndpoint("test.example.org", "192.0.2.1", chain, false)).rejects.toThrow("HTTP/2");
    expect(tls).toHaveBeenCalledWith(expect.objectContaining({ port: 443, ALPNProtocols: ["h2"] }), expect.any(Function));
    expect(tls).toHaveBeenCalledWith(expect.objectContaining({ port: 853, ALPNProtocols: undefined }), expect.any(Function));
  } finally {
    tls.mockReset();
  }
});

it("requests Ubuntu reinstall only with a confirmed provider contract and a positive receipt", async () => {
  const before = { ...env() };
  const request = vi
    .fn()
    .mockResolvedValueOnce(Response.json({ ok: true }))
    .mockResolvedValueOnce(Response.json({ ok: false }));
  const provider = new NetGrid(request);
  try {
    Object.assign(env(), { NETGRID_API_KEY: "fake", NETGRID_CONTRACT_VERIFIED: "0" });
    await expect(provider.reinstall("123", "temporary")).rejects.toThrow();
    expect(request).not.toHaveBeenCalled();
    env().NETGRID_CONTRACT_VERIFIED = "1";
    await provider.reinstall("123", "temporary");
    expect(request).toHaveBeenCalledWith(
      "https://billing.netgrid.host/api/v1/ext/vps/123/reinstall",
      expect.objectContaining({ method: "POST", body: JSON.stringify({ os_id: "ubuntu-24.04", password: "temporary" }) }),
    );
    await expect(provider.reinstall("123", "temporary")).rejects.toThrow();
  } finally {
    Object.assign(env(), before);
  }
});

it
  .skipIf(!process.env.DEDICATED_TEST_DATABASE_URL)
  .each(["initial issue", "success", "SSH timeout", "lost receipt", "dns failure", "partial write", "wrong VPS", "external initial", "external replace", "external to external", "external conflict"])(
  "handles Dedicated provisioning and replacement for one tenant — %s",
  async (scenario) => {
    vi.clearAllMocks();
    const client = postgres(process.env.DEDICATED_TEST_DATABASE_URL!, { max: 1 });
    const before = { ...env() },
      stop = Error("rollback");
    const admin = { id: null, email: "admin@example.org" };
    const location = family.locations[0]!.id,
      dc = dataCenters[location]!;
    const provider = new NetGrid(vi.fn());
    const old = {
      id: "111",
      hostname: "original",
      ip: "1.1.1.1",
      status: "active",
      dc_id: 42,
      auto_renew: true,
      monthly_price: 298,
      paid_until: new Date(Date.now() + 86400000).toISOString(),
    };
    vi.spyOn(provider, "locations").mockResolvedValue([dc]);
    vi.spyOn(provider, "list").mockResolvedValue([old]);
    vi.spyOn(provider, "balance").mockResolvedValue(3000);
    const reinstall = vi.spyOn(provider, "reinstall").mockResolvedValue();
    const chain = rootCertificates[0]!;
    tls.mockImplementation((opts, connected) => {
      queueMicrotask(connected);
      return {
        alpnProtocol: opts.ALPNProtocols?.[0],
        once: vi.fn(), setTimeout: vi.fn(), destroy: vi.fn(), getPeerCertificate: () => new X509Certificate(chain),
      };
    });
    try {
      Object.assign(env(), { DEDICATED_AUTOMATION: "1", LAVA_MOCK: "0", NETGRID_CONTRACT_VERIFIED: "1" });
      await client.begin(async (tx) => {
        vi.mocked(sql).mockReturnValue(
          Object.assign(tx, { begin: tx.savepoint, options: client.options }) as unknown as ReturnType<typeof sql>,
        );
        vi.mocked(db).mockReturnValue(drizzle(tx as unknown as ReturnType<typeof postgres>, { schema }));
        await tx`insert into settings(key,value) values('netgrid',${JSON.stringify({ available: [dc] })}::text::jsonb)`;
        await tx`insert into users(id,email) values('pilot','pilot@example.org')`;
        await tx`insert into dedicated_servers(id,user_id,slug,status,location) values('pilot','pilot','pilot','ready','old')`;
        await tx`insert into nodes(id,name,kind,ip,tenant_user_id,secret_hash) values('old','original','dedicated','1.1.1.1','pilot','hash')`;
        await tx`insert into dedicated_instances(id,server_id,node_id,provider_id,provider_hostname,ip,dc_id,status,monthly_cost_cents_eur,host_fingerprint)
          values('old','pilot','old','111','original','1.1.1.1',42,'ready',298,'SHA256:old')`;
        await tx`insert into dedicated_certificates(server_id,fullchain,encrypted_key,expires_at,applied_at)
          values('pilot',${chain},'key',now()+interval '30 days',now())`;
        await tx`insert into dedicated_profiles(id,server_id,label,token_hash,encrypted_token) values('profile','pilot','p','hash','sealed')`;
        await tx`insert into dedicated_ip_bindings(id,server_id,kind,ip) values('binding','pilot','static','9.9.9.9')`;
        const replace = () => replaceDedicated(admin, "pilot", "old", location);
        await expect(replace()).rejects.toMatchObject({ status: 409 });
        await tx`insert into subscriptions(id,user_id,plan,status,period_end) values('sub','pilot','dedicated_family','cancelled',now()+interval '1 day')`;
        if (scenario.startsWith("external")) {
          const initial = scenario === "external initial";
          const externalOld = scenario === "external to external";
          const address = "8.8.8.8";
          if (initial) {
            await tx`update dedicated_instances set status='released' where id='old'`;
            await tx`update dedicated_servers set status='pending' where id='pilot'`;
          }
          if (externalOld) await tx`update dedicated_instances set external=true,provider_id=null,provider_hostname=null where id='old'`;
          const attach = (ip: string) => attachExternal(admin,"pilot",initial ? null : "old",ip);
          const get = vi.spyOn(provider, "get").mockResolvedValue(old);
          const order = vi.spyOn(provider, "order");
          const tick = async () => {
            await tx`update dedicated_operations set next_attempt_at=now() where server_id='pilot'`;
            await runProvisioner(provider);
          };
          env().NETGRID_CONTRACT_VERIFIED = "0";
          await expect(attach("10.1.2.3")).rejects.toMatchObject({status:400});
          await expect(attach(old.ip)).rejects.toMatchObject({status:409});
          await attach(address);
          await expect(attach(address)).rejects.toMatchObject({status:409});
          const [next] = await tx`select id from dedicated_instances where ip=${address}::inet`;
          expect((await familyOverview()).servers[0]!.jobs).toMatchObject([{external:true,target_ip:address}]);
          resolve.mockResolvedValue([scenario === "external conflict" ? address : old.ip]);
          external.mockImplementation(async (_ip, pin) => pin("SHA256:pin"));
          await tick();
          if (scenario === "external conflict") {
            expect(external).not.toHaveBeenCalled();
            expect((await familyOverview()).servers[0]?.operation).toBe("needs_attention");
            const [task] = (await familyOverview()).servers[0]!.jobs;
            await manageOperation(admin,"pilot","delete",task);
            await attach("9.9.9.9");
            expect((await familyOverview()).servers[0]!.ip).toBe(old.ip);
            throw stop;
          }
          expect(external).toHaveBeenCalledWith(address, expect.any(Function));
          await tick();
          expect(install).toHaveBeenCalledWith(address,next!.id,expect.any(String),"SHA256:pin",true);
          expect(bootstrap).not.toHaveBeenCalled();
          if (!initial) {
            expect(sync).not.toHaveBeenCalled();
            expect((await familyOverview()).servers[0]?.ip).toBe(old.ip);
          }
          await tx`update nodes set last_seen_at=now(),last_health=jsonb_build_object(
            'state','applied','instance',${next!.id}::text,'configVersion',(select config_version from dedicated_servers where id='pilot'))
            where ip=${address}`;
          if (!initial) {
            await tick();
            expect((await familyOverview()).servers[0]?.ip).toBe(old.ip);
          }
          expect(sync).toHaveBeenCalledWith("pilot.example.org","pilot",address);
          resolve.mockResolvedValue([address]);
          await tick();
          expect(order).not.toHaveBeenCalled();
          expect(get).not.toHaveBeenCalled();
          expect(await tx`select external,provider_id from dedicated_instances where status='ready' and ru_check_at is not null`)
            .toEqual([{external:true,provider_id:null}]);
          expect((await familyOverview()).servers[0]).toMatchObject({ip:address,external:true,replaceable:true});
          expect(await tx`select id from dedicated_profiles where encrypted_token='sealed'`).toHaveLength(1);
          expect(await tx`select id from dedicated_ip_bindings where id='binding'`).toHaveLength(1);
          if (!initial && !externalOld) {
            env().NETGRID_CONTRACT_VERIFIED = "1";
            await tick();
            expect(reinstall).toHaveBeenCalledWith(old.id, expect.any(String));
            bootstrap.mockImplementationOnce(async (_ip, pin) => pin("SHA256:new"));
            await tick();
            expect(bootstrap).toHaveBeenCalledWith(old.ip, expect.any(Function), reinstall.mock.calls[0]![1]);
          } else {
            expect(await tx`select id from dedicated_operations where kind='reinstall'`).toHaveLength(0);
          }
          await expect(familyAction(admin,"pilot","reboot")).rejects.toMatchObject({status:409});
          await familyAction(admin,"pilot","sync_dns");
          await tick();
          expect((await familyOverview()).servers[0]!.jobs).toHaveLength(0);
          await tx`update subscriptions set period_end=now()-interval '1 day'`;
          await lifecycle();
          await tick();
          expect(sync).toHaveBeenLastCalledWith("pilot.example.org","pilot",address,true);
          expect(await tx`select id from dedicated_instances where status='released' and id=${next!.id}`).toHaveLength(1);
          expect(await tx`select key from settings where key='dedicated-released:null'`).toHaveLength(0);
          throw stop;
        }
        if (scenario === "initial issue") {
          await tx`update dedicated_servers set status='provisioning' where id='pilot'`;
          await tx`update dedicated_instances set status='verifying' where id='old'`;
          await tx`insert into dedicated_operations(id,server_id,instance_id,kind,idempotency_key)
            values('initial','pilot','old','create','initial')`;
          await tx`update nodes set last_seen_at=now(), last_health=jsonb_build_object(
            'state','applied','instance','old','configVersion',(select config_version from dedicated_servers where id='pilot'))
            where id='old'`;
          vi.spyOn(provider, "get").mockResolvedValue(old);
          resolve.mockResolvedValue([old.ip]);
          await runProvisioner(provider);
          expect(await tx`select id from dedicated_instances where status='ready' and ru_check_at<=now()`).toEqual([{ id: "old" }]);
          expect(await tx`select id from mail_outbox where subject='Ваш Dedicated готов'`).toHaveLength(1);
          throw stop;
        }
        await expect(replaceDedicated(admin, "pilot", "old", "absent")).rejects.toMatchObject({ status: 400 });
        await replace();
        await expect(replace()).rejects.toMatchObject({ status: 409 });
        await expect(familyAction(admin, "pilot", "sync_dns")).rejects.toMatchObject({ status: 409 });
        expect((await familyOverview()).servers).toMatchObject([{ ip: old.ip, kind: "replace", target_location: location }]);
        const [job] = await tx`select * from dedicated_operations where kind='replace'`;
        const next = {
          ...old,
          id: "222",
          hostname: hostname("pilot", job!.instance_id),
          ip: "8.8.8.8",
          dc_id: dc,
          ssh_host_key_sha256: "pin",
        };
        const order = vi.spyOn(provider, "order").mockResolvedValue(next);
        vi.spyOn(provider, "get").mockImplementation(async (id) =>
          id === next.id ? next : { ...old, hostname: scenario === "wrong VPS" ? "other" : old.hostname },
        );
        async function tick() {
          await tx`update dedicated_operations set next_attempt_at=now() where server_id='pilot'`;
          await runProvisioner(provider);
        }
        await tick();
        expect(order).toHaveBeenCalledWith(next.hostname, dc, expect.any(Function));
        await tx`update dedicated_operations set attempts=60 where kind='replace'`;
        bootstrap.mockRejectedValueOnce(Error("SSH not ready"));
        await tick();
        expect((await tx`select status,consecutive_errors from dedicated_operations`)[0]).toMatchObject({
          status: "retry_wait",
          consecutive_errors: 1,
        });
        await tick();
        await tick();
        await tick();
        expect(sync).not.toHaveBeenCalled();
        expect(order).toHaveBeenCalledTimes(1);
        const [server] = await tx`select config_version from dedicated_servers where id='pilot'`;
        await tx`update nodes set last_seen_at=now(),last_health=${JSON.stringify({ state: "applied", configVersion: server!.config_version, instance: job!.instance_id })}::text::jsonb where name=${next.hostname}`;
        if (scenario === "partial write") sync.mockRejectedValueOnce(Error("Wildcard update failed"));
        await tick();
        expect(tls).toHaveBeenCalledTimes(2);
        expect(sync).toHaveBeenCalledWith("pilot.example.org", "pilot", next.ip);
        expect((await familyOverview()).servers[0]?.ip).toBe(old.ip);
        expect(reinstall).not.toHaveBeenCalled();
        expect(await tx`select id from dedicated_instances where ru_check_at is not null`).toHaveLength(0);
        if (scenario === "dns failure" || scenario === "partial write") {
          if (scenario === "dns failure") {
            await tx`update dedicated_operations set consecutive_errors=12 where kind='replace'`;
            resolve.mockRejectedValue(Error("DNS unavailable"));
            await tick();
          }
          expect(sync).toHaveBeenLastCalledWith("pilot.example.org", "pilot", old.ip);
          expect((await familyOverview()).servers[0]).toMatchObject({ ip: old.ip, operation: "needs_attention" });
          expect(await tx`select id from dedicated_operations where kind='reinstall'`).toHaveLength(0);
        } else {
          resolve.mockResolvedValue([next.ip]);
          await tick();
          expect((await familyOverview()).servers).toMatchObject([{ ip: next.ip, location, kind: "reinstall" }]);
          expect(await tx`select id from dedicated_instances where ru_check_at is not null`).toEqual([{ id: job!.instance_id }]);
          expect((await tx`select enabled,tenant_user_id from nodes where id='old'`)[0]).toMatchObject({
            enabled: false,
            tenant_user_id: null,
          });
          expect(await tx`select id from dedicated_profiles where encrypted_token='sealed'`).toHaveLength(1);
          expect(await tx`select id from dedicated_ip_bindings where id='binding'`).toHaveLength(1);
          expect(await tx`select server_id from dedicated_certificates where server_id='pilot'`).toHaveLength(1);
          expect(await tx`select id from mail_outbox where text like '%8.8.8.8%'`).toHaveLength(1);
          if (scenario === "lost receipt") reinstall.mockRejectedValueOnce(Error("timeout"));
          await tick();
          if (scenario === "wrong VPS") expect(reinstall).not.toHaveBeenCalled();
          else expect(reinstall).toHaveBeenCalledWith(old.id, expect.any(String));
          if (scenario === "lost receipt") {
            await expect(familyAction(admin, "pilot", "retry")).rejects.toMatchObject({ status: 409 });
            const [pending] = (await familyOverview()).servers[0]!.jobs;
            await manageOperation(admin, "pilot", "delete", pending);
            await tick();
            expect(reinstall).toHaveBeenCalledTimes(1);
            expect((await familyOverview()).servers[0]!.jobs).toEqual([]);
            expect(await tx`select key from settings where key='dedicated-released:111'`).toHaveLength(1);
          }
          if (scenario === "success" || scenario === "SSH timeout") {
            const temporary = reinstall.mock.calls[0]![1];
            expect(temporary).toHaveLength(32);
            const [record] = await tx`select value from settings where key='dedicated-released:111'`;
            expect(JSON.stringify(record!.value)).not.toContain(temporary);
            const [prior] = await tx`select bootstrap_secret from dedicated_instances where id='old'`;
            expect(prior!.bootstrap_secret).toBeTruthy();
            expect(prior!.bootstrap_secret).not.toContain(temporary);
            expect((await familyOverview()).servers[0]?.operation).toBe("retry_wait");
            await expect(replace()).rejects.toMatchObject({ status: 409 });
            bootstrap.mockClear();
            old.status = "installing";
            await tick();
            expect(bootstrap).not.toHaveBeenCalled();
            old.status = "active";
            bootstrap.mockImplementationOnce(async (_ip, pin) => pin("SHA256:old"));
            await tick();
            expect((await familyOverview()).servers[0]?.operation).toBe("retry_wait");
            expect(bootstrap).toHaveBeenCalledWith(old.ip, expect.any(Function), temporary);
            if (scenario === "SSH timeout")
              await tx`update dedicated_operations set consecutive_errors=12 where kind='reinstall'`;
            bootstrap.mockImplementationOnce(async (_ip, pin) => {
              await pin("SHA256:new");
              throw Error("SSH disconnected");
            });
            await tick();
            if (scenario === "success") {
              await tick();
              expect(bootstrap).toHaveBeenLastCalledWith(old.ip, "SHA256:new", temporary);
              expect((await familyOverview()).servers[0]!.jobs).toHaveLength(0);
            } else {
              expect((await familyOverview()).servers[0]?.operation).toBe("needs_attention");
            }
            expect(reinstall).toHaveBeenCalledTimes(1);
            expect(await tx`select status,host_fingerprint,bootstrap_secret from dedicated_instances where id='old'`)
              .toEqual([{ status: "released", host_fingerprint: "SHA256:new", bootstrap_secret: null }]);
            expect(await tx`select id from dedicated_instances where status='ready'`).toEqual([{ id: job!.instance_id }]);
            if (scenario === "SSH timeout") {
              await tx`insert into users(id,email) values('other','other@example.org')`;
              await tx`insert into dedicated_servers(id,user_id,slug,status,location) values('other','other','other','pending','')`;
              await tx`insert into subscriptions(id,user_id,plan,status,period_end)
                values('other','other','dedicated_family','active',now()+interval '1 day')`;
              await expect(attachExternal(admin, "other", null, old.ip)).rejects.toMatchObject({
                status: 409, message: "Этот IP уже занят.",
              });
            }
          }
        }
        throw stop;
      });
    } catch (e) {
      if (e !== stop) throw e;
    } finally {
      Object.assign(env(), before);
      await client.end();
    }
  },
);
