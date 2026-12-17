import { renderToStaticMarkup } from "react-dom/server";
import { DedicatedSettings } from "@/components/admin/DedicatedSettings";
import { runAdminAction } from "../admin-actions";
import { vi, expect, it } from "vitest";
import { drizzle } from "drizzle-orm/postgres-js";
import postgres from "postgres";
import { db, schema } from "../db/client";
import { customHost, host, manualDedicated, seal, unseal } from "../dedicated-access";
import { eq } from "drizzle-orm";
import { connection, dedicatedAccount, mutateDedicated } from "../dedicated-account";
import { handleDynDnsUpdate } from "../ddns";

vi.mock("../dedicated-access", async (original) => {
  const actual = await original<typeof import("../dedicated-access")>();
  return { ...actual, family: { ...actual.family, domain: "dns.example.org" } };
});
vi.mock("../db/client", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../db/client")>()),
  db: vi.fn(),
}));

it("isolates encrypted profile addresses", () => {
  const blob = seal("a", "phone", "demo");
  expect(unseal("a", "phone", blob)).toBe("demo");
  expect(() => unseal("b", "phone", blob)).toThrow();
  expect(() => unseal("a", "tablet", blob)).toThrow();
});
it("rejects suffixes and overlaps with built-in services", () => {
  for (const d of ["co.uk", "github.io", "pereval.top", "x.claude.ai", "127.0.0.1"]) expect(() => customHost(d)).toThrow();
  expect(host("Пример.РФ")).toBe("xn--e1afmkfd.xn--p1ai");
});

it.skipIf(!process.env.DEDICATED_TEST_DATABASE_URL)(
  "manual Family account, independent IP bindings, quotas and restrictions",
  async () => {
    const client = postgres(process.env.DEDICATED_TEST_DATABASE_URL!, { max: 1 });
    const store = drizzle(client, { schema });
    const done = new Error("rollback");
    const who = { id: null, email: "admin@example.org" };
    try {
      await store.transaction(async (tx) => {
        vi.mocked(db).mockReturnValue(tx as unknown as ReturnType<typeof db>);
        for (const id of ["first", "second"]) {
          await tx.insert(schema.users).values({ id, email: id + "@account.example.org" });
          await manualDedicated(who, id, 30);
          await mutateDedicated(id, { action: "ips.add", kind: "static", value: "1.1.1.1" });
        }
        expect(await DedicatedSettings({ userId: "missing" })).toBeNull();
        const first = await dedicatedAccount("first");
        await manualDedicated(who, "first", 10);
        expect(Date.parse((await dedicatedAccount("first"))!.until!) - Date.parse(first!.until!)).toBe(864000000);
        const ip = first!.ips[0]!;
        await expect(mutateDedicated("second", { action: "ips.remove", id: ip.id })).rejects.toMatchObject({ status: 404 });
        const push = await mutateDedicated("first", { action: "ips.add", kind: "ddns_push", value: "" });
        const auth = { login: push.login!, password: push.key! };
        expect((await handleDynDnsUpdate(auth, null, "8.8.8.8")).body).toBe("good");
        expect((await handleDynDnsUpdate(auth, null, "8.8.8.8")).body).toBe("nochg");
        const service = { action: "services.save" as const, name: "Demo", domains: ["demo.example.org"] };
        await expect(mutateDedicated("first", service)).rejects.toMatchObject({ status: 409 });
        for (const id of ["rkn", "mininform"]) {
          await tx.insert(schema.domainBlocklistSources).values({ id, version: 1 });
          await tx
            .insert(schema.domainBlocklistImports)
            .values({
              id,
              sourceId: id,
              baseVersion: 0,
              publishedVersion: 1,
              author: "test",
              mode: "replace",
              digest: "demo",
              report: {},
            });
        }
        await tx.insert(schema.domainBlocklistEntries).values({ importId: "rkn", domain: "blocked.example.org" });
        await expect(mutateDedicated("first", { ...service, domains: ["sub.blocked.example.org"] })).rejects.toMatchObject({
          status: 400,
        });
        await mutateDedicated("first", service);
        const sid = (await dedicatedAccount("first"))!.services[0]!.id;
        await expect(mutateDedicated("second", { action: "services.delete", id: sid })).rejects.toMatchObject({ status: 404 });
        await mutateDedicated("first", { action: "services.toggle", id: sid, enabled: false });
        await mutateDedicated("first", { action: "categories.toggle", id: "ai", enabled: false });
        await mutateDedicated("first", { action: "exclusions.add", domain: "skip.example.org" });
        for (let i = 0; i < 10; i++) await mutateDedicated("first", { action: "profiles.add", label: "Phone " + i });
        await expect(mutateDedicated("first", { action: "profiles.add", label: "Extra" })).rejects.toMatchObject({ status: 409 });
        const profile = (await dedicatedAccount("first"))!.profiles[0]!;
        await expect(mutateDedicated("second", { action: "profiles.revoke", id: profile.id })).rejects.toMatchObject({
          status: 404,
        });
        await expect(connection("first",profile.id)).rejects.toMatchObject({status:409});
        const [server]=await tx.update(schema.dedicatedServers).set({status:"ready"})
          .where(eq(schema.dedicatedServers.userId,"first")).returning();
        const serverId=server!.id;
        await tx.insert(schema.nodes).values({id:"node-first",name:"first",kind:"dedicated",tenantUserId:"first",secretHash:"test"});
        await tx.insert(schema.dedicatedInstances).values({serverId,nodeId:"node-first",dcId:1,monthlyCostCentsEur:298,ip:"192.0.2.9",status:"ready"});
        await tx.insert(schema.dedicatedCertificates).values({serverId,fullchain:"fixture",encryptedKey:"fixture",expiresAt:new Date(Date.now()+60000),appliedAt:new Date()});
        const addresses=await connection("first",profile.id);
        expect(addresses.dot).toMatch(/^[a-z2-7]{20}\./);
        expect(addresses.doh).toContain("/dns/"+addresses.dot.split(".")[0]);
        expect(JSON.stringify(await dedicatedAccount("first"))).not.toContain(addresses.dot.split(".")[0]);
        const view = async () => renderToStaticMarkup((await DedicatedSettings({ userId: "first" }))!);
        const html = await view();
        for (const expected of ["Phone 0", "192.0.2.9", "1.1.1.1", "8.8.8.8", push.login!, "demo.example.org", "Отключён", "skip.example.org"])
          expect(html).toContain(expected);
        const token = addresses.dot.split(".")[0]!;
        expect(html).not.toContain(token);
        expect(html).not.toContain(push.key!);
        const reveal = (profileId: string) =>
          runAdminAction(who, { action: "dedicated.profile", userId: "first", profileId });
        await mutateDedicated("second", { action: "profiles.add", label: "Other tenant" });
        const other = (await dedicatedAccount("second"))!.profiles[0]!;
        await expect(reveal(other.id)).rejects.toMatchObject({ status: 404 });
        expect(await view()).not.toContain(other.label);
        const revealed = await reveal(profile.id);
        expect(revealed.profile).toMatchObject({ doh: addresses.doh, dot: addresses.dot });
        expect(revealed.profile?.mobileconfig).toContain(addresses.doh);
        const audits = await tx.select().from(schema.auditLog).where(eq(schema.auditLog.action, "dedicated.profile"));
        expect(audits).toMatchObject([{ details: { targetUserId: "first", profileId: profile.id, admin: who.email } }]);
        expect(JSON.stringify(audits)).not.toContain(token);
        await mutateDedicated("first", { action: "profiles.rotate", id: profile.id });
        expect(await view()).toContain("Прежний токен действует до");
        expect((await connection("first",profile.id)).dot).not.toBe(addresses.dot);
        await mutateDedicated("first",{action:"resync"});
        await expect(mutateDedicated("first",{action:"resync"})).rejects.toMatchObject({status:429});
        await mutateDedicated("first", { action: "profiles.revoke", id: profile.id });
        await expect(connection("first",profile.id)).rejects.toMatchObject({status:404});
        await expect(reveal(profile.id)).rejects.toMatchObject({ status: 404 });
        expect(await view()).toContain("Отозванные профили");
        const result = (await dedicatedAccount("first"))!;
        expect(result.profiles).toHaveLength(9);
        expect(result.exclusions).toContain("skip.example.org");
        expect(result.services[0]?.enabled).toBe(false);
        expect(result.categories.find((c) => c.id === "ai")?.enabled).toBe(false);
        await manualDedicated(who, "first", null);
        expect(await view()).not.toContain("Показать токен и адреса");
        await expect(reveal(result.profiles[0]!.id)).rejects.toMatchObject({ status: 409 });
        await expect(mutateDedicated("first", service)).rejects.toMatchObject({ status: 403 });
        throw done;
      });
    } catch (e) {
      if (e !== done) throw e;
    } finally {
      await client.end();
    }
  },
);
