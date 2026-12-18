import { expect, it, vi } from "vitest";
import postgres from "postgres";
import { sql, type schema } from "../db/client";
import { buildDomains, dedicatedReport, dedicatedSnapshot, dedicatedVersion } from "../dedicated-config";
import { catalog } from "../catalog";
import { GET as ping } from "@/app/api/check/ping/route";

vi.mock("../db/client", () => ({ sql: vi.fn() }));

it("excludes disabled categories and applies parent restrictions before custom domains", () => {
  const d = buildDomains(["ai"], ["api.example.org","test.example.net"], ["direct.example.net"], ["example.org"]);
  expect(d.allowed).not.toContain("claude.ai");
  expect(d.allowed).not.toContain("api.example.org");
  expect(d.allowed).toContain("test.example.net");
  expect(d.excluded).toContain("direct.example.net");
});

it.skipIf(!process.env.DEDICATED_TEST_DATABASE_URL)("isolates tenants and rejects outdated reports", async () => {
  const db = postgres(process.env.DEDICATED_TEST_DATABASE_URL!, {max:1});
  const rollback = new Error("done");
  try {
    await db.begin(async tx => {
      vi.mocked(sql).mockReturnValue(new Proxy(tx, {
        get(target, key) {
          if (key === "begin") return (...args: unknown[]) => tx.savepoint(args.at(-1) as (inner: typeof tx) => unknown);
          return Reflect.get(target,key);
        }
      }) as unknown as ReturnType<typeof sql>);
      for (const n of ["one","two"]) {
        await tx`insert into users (id,email) values (${n},${n+"@example.org"})`;
        await tx`insert into nodes (id,name,kind,secret_hash,tenant_user_id) values (${n},${n},'dedicated',${n},${n})`;
        await tx`insert into dedicated_servers (id,user_id,slug,location,status) values (${n},${n},${n},'nl','ready')`;
        await tx`insert into dedicated_instances (id,server_id,node_id,ip,dc_id,status,monthly_cost_cents_eur)
            values (${n},${n},${n},${n === "one" ? "192.0.2.1" : "192.0.2.2"},1,'ready',298)`;
        await tx`insert into dedicated_custom_services (id,server_id,name) values (${n},${n},'custom')`;
        await tx`insert into dedicated_custom_domains (service_id,domain) values (${n},${n+".example.org"})`;
      }
      const node = {id:"one",kind:"dedicated",tenantUserId:"one",secretHash:"one"} as typeof schema.nodes.$inferSelect;
      async function beaconTier(ip: string) {
        const response = await ping(new Request("https://check.pereval.top/ping", { headers: { "X-Real-IP": ip } }));
        expect(response.status).toBe(200);
        expect(response.headers.get("cache-control")).toBe("no-store");
        return (await response.json()).tier;
      }
      expect(await beaconTier("192.0.2.1")).toBe("none");
      expect((await dedicatedSnapshot(node)).allowed).not.toContain(catalog.meta.check_domain);
      await tx`insert into subscriptions (id,user_id,plan,status,period_end)
        values ('active-family','one','dedicated_family','active',now()+interval '1 day')`;
      expect(await beaconTier("192.0.2.1")).toBe("dedicated");
      expect(await beaconTier("192.0.2.2")).toBe("none");
      const beforeProbe = await dedicatedSnapshot(node);
      expect(beforeProbe.proxy_probe).toBe(false);
      await tx`update dedicated_instances set ru_check_at=now() where id='one'`;
      expect(await dedicatedVersion(node)).toBe(beforeProbe.version);
      await tx`update dedicated_instances set software_version='dedicated-6' where id='one'`;
      const pending = await dedicatedSnapshot(node);
      expect(pending.proxy_probe).toBe(true);
      expect(pending.ips).toEqual(beforeProbe.ips);
      expect(pending.allowed).toEqual(beforeProbe.allowed);
      expect(pending.version).not.toEqual(beforeProbe.version);
      await tx`update dedicated_instances set ru_check_at=now()+interval '6 minutes' where id='one'`;
      expect(await dedicatedVersion(node)).toBe(pending.version);
      await tx`update dedicated_instances set ru_check_at=null where id='one'`;
      expect(await dedicatedVersion(node)).toBe(beforeProbe.version);
      expect((await dedicatedSnapshot(node)).allowed).not.toContain("one.example.org");
      expect((await dedicatedSnapshot(node)).allowed).toContain(catalog.meta.check_domain);
      await tx`insert into domain_blocklist_sources (id,version) values ('rkn',1),('mininform',1)`;
      await tx`insert into domain_blocklist_imports(id,source_id,base_version,published_version,author,digest,mode,report)
        values ('a','rkn',0,1,'a','a','replace','{}'),('b','mininform',0,1,'a','b','replace','{}')`;
      await tx`insert into domain_blocklist_entries values ('a','direct.one.example.org'),('b','private.two.example.org')`;
      const snapshot = await dedicatedSnapshot(node);
      expect(snapshot.allowed).toContain("one.example.org");
      expect(snapshot.allowed).not.toContain("two.example.org");
      expect(snapshot.excluded).toContain("direct.one.example.org");
      expect(snapshot.excluded).not.toContain("private.two.example.org");
      expect(snapshot.version).toEqual(await dedicatedVersion(node));
      await expect(dedicatedSnapshot({...node,tenantUserId:"two"})).rejects.toMatchObject({status:403});
      const report = {version:snapshot.version,software:"test",instance:"one",state:"applied" as const};
      await dedicatedReport(node,report);
      await tx`update dedicated_servers set status='suspended' where id='one'`;
      expect((await dedicatedSnapshot(node)).mode).toBe("plain");
      expect(await beaconTier("192.0.2.1")).toBe("none");
      await expect(dedicatedReport(node,report)).rejects.toMatchObject({status:409});
      await tx`update nodes set enabled=false where id='one'`;
      await expect(dedicatedVersion(node)).rejects.toMatchObject({status:403});
      throw rollback;
    });
  } catch(e) { if (e!==rollback) throw e; }
  finally { await db.end(); }
});
