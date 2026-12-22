import { expect, it, vi } from "vitest";
import { drizzle } from "drizzle-orm/postgres-js";
import postgres from "postgres";
import { finishOrders } from "@/jobs/dedicated";
import { dnsMode } from "../subscription";
import { cancelSubscription, createInvoice, LavaError } from "../lava";
import { db, sql, schema as s } from "../db/client";
import { family } from "../dedicated-access";
import { familyCheckout, familyPayment, renewableProIds } from "../family-billing";
import { Cloudflare } from "../cloudflare";
import { NetGrid, forecast, hostname } from "../netgrid";
import { env } from "../env";
vi.mock("../db/client", async (original) => ({ ...(await original<typeof import("../db/client")>()), db: vi.fn(), sql: vi.fn() }));
vi.mock("../lava", async original => {
  const lava = await original<typeof import("../lava")>();
  return { ...lava, cancelSubscription: vi.fn(), createInvoice: vi.fn(lava.createInvoice) };
});
vi.mock("../mail", () => ({ enqueueAdminMail: vi.fn(), enqueueMail: vi.fn() }));
vi.mock("../policy", () => ({ bumpPolicyVersion: vi.fn() }));
vi.mock("../acl", () => ({ bumpAclVersion: vi.fn() }));

it("manages only owned DNS-only records and removes its challenge", async () => {
  const rows = new Map<string, Record<string, string>>();
  const request = vi.fn(async (url: RequestInfo | URL, options?: RequestInit) => {
    const u = new URL(String(url)),
      id = u.pathname.split("/").at(-1)!;
    let result: unknown;
    if (options?.method === "GET") result = Array.from(rows.values()).filter((r) => r.name === u.searchParams.get("name"));
    else if (options?.method === "DELETE") {
      rows.delete(id);
      result = { id };
    } else {
      const key = crypto.randomUUID();
      result = { ...JSON.parse(String(options?.body)), id: key };
      rows.set(key, result as Record<string, string>);
    }
    return Response.json({ success: true, result });
  });
  const cf = new Cloudflare("demo", "a".repeat(32), request);
  const host = "demo.example.org";
  await cf.sync(host, "first", "1.1.1.1");
  await cf.sync(host, "first", "1.1.1.1");
  expect(rows.size).toBe(2);
  expect([...rows.values()].every((r) => !r.proxied)).toBe(true);
  await expect(cf.sync(host, "other", "1.1.1.1", true)).rejects.toThrow();
  const a = await cf.addChallenge(host, "a"),
    b = await cf.addChallenge(host, "b");
  await a();
  expect(rows.size).toBe(3);
  await b();
  await cf.sync(host, "first", "1.1.1.1", true);
  expect(rows.size).toBe(0);
});
it("blocks unverified provider calls and budgets for existing VPS", async () => {
  const request = vi.fn();
  const e = env(),
    old = e.NETGRID_CONTRACT_VERIFIED;
  e.NETGRID_CONTRACT_VERIFIED = "";
  try {
    await expect(new NetGrid(request).reboot("1")).rejects.toThrow();
    expect(request).not.toHaveBeenCalled();
  } finally {
    e.NETGRID_CONTRACT_VERIFIED = old;
  }
  expect(
    forecast(
      [
        {
          id: "1",
          hostname: "demo",
          status: "active",
          dc_id: 1,
          auto_renew: false,
          monthly_price: 298,
          paid_until: new Date(10 * 86400000).toISOString(),
        },
      ],
      596,
      0,
    ),
  ).toMatchObject({ due7: 0, due14: 298, days: 60 });
});
it.skipIf(!process.env.DEDICATED_TEST_DATABASE_URL).each([
  ["active", true, true],
  ["active", false, false],
  ["cancelled", true, false],
  ["expired", true, false],
  ["past_due", true, true],
  ["manual", true, false],
  ["no-contract", true, false],
] as const)("Family checkout and renewal with Pro %s, consent %s", async (state, consent, shouldCancel) => {
    vi.mocked(cancelSubscription).mockClear();
    const client = postgres(process.env.DEDICATED_TEST_DATABASE_URL!, { max: 1 });
    const rollback = new Error("rollback");
    const before = { ...env() },
      enabled = family.enabled,
      locations = family.locations;
    try {
      Object.assign(env(), { LAVA_MOCK: "1", DEDICATED_SALES: "1", DEDICATED_SALES_LIMIT: 1, DEDICATED_BETA_EMAILS: "" });
      family.enabled = true;
      family.locations = [{ id: "de", name: "DE" }];
      await client.begin(async (conn) => {
          const adapter = Object.assign(conn, { begin: conn.savepoint, options: client.options }) as unknown as typeof client;
          vi.mocked(sql).mockReturnValue(adapter);
          const tx = drizzle(adapter, { schema: s });
          vi.mocked(db).mockReturnValue(tx as unknown as ReturnType<typeof db>);
          const user = { id: crypto.randomUUID(), email: "buyer@example.org" };
          await tx.insert(s.users).values(user);
          await tx
            .insert(s.domainBlocklistSources)
            .values(["rkn", "mininform"].map((id) => ({ id, version: 1, publishedAt: new Date() })));
          const status = state === "manual" || state === "no-contract" ? "active" : state;
          const periodEnd = new Date(Date.now() + (state === "expired" ? -1 : 1) * 86400000);
          const [pro] = await tx.insert(s.subscriptions).values({
            userId: user.id, plan: "pro", status, periodEnd,
            provider: state === "manual" ? "manual" : "lava",
            parentContractId: state === "no-contract" ? null : "pro-contract",
          }).returning();
          expect(await renewableProIds(user.id)).toEqual(state === "active" || state === "past_due" ? [pro!.id] : []);
          const extra = state === "active" ? (await tx.insert(s.subscriptions).values({
            userId: user.id, plan: "extra_ip", status: "active", periodEnd, parentContractId: "old-extra",
          }).returning())[0] : undefined;
          const input = { location: "de", currency: "USD" as const, cancelPro: consent };
          await expect(familyCheckout(user, { ...input, location: "invalid" })).rejects.toMatchObject({ code: "location_unavailable" });
          vi.mocked(createInvoice).mockRejectedValueOnce(new LavaError(503, "no available server"));
          await expect(familyCheckout(user, input)).rejects.toMatchObject({ status: 503, code: "lava_unavailable" });
          const order = await familyCheckout(user, input);
          const other = { id: crypto.randomUUID(), email: "other@example.org" };
          await expect(familyCheckout(other, input)).rejects.toMatchObject({ status: 409, code: "dedicated_full" });
          expect((await familyCheckout(user, input)).ref).toBe(order.ref);
          const [inv] = await tx.select().from(s.invoices);
          const event = { eventType: "payment.success", buyer: user, contractId: inv!.id, amount: 14, currency: "USD" };
          await expect(familyPayment({ ...event, amount: 1 })).rejects.toThrow();
          await familyPayment(event);
          await familyPayment(event);
          await expect(familyCheckout(other, input)).rejects.toMatchObject({ code: "dedicated_full" });
          expect(await tx.select().from(s.dedicatedOperations)).toHaveLength(1);
          expect((await tx.select().from(s.dedicatedOrders))[0]?.cancelAfterReady.sort()).toEqual(shouldCancel ? [pro!.id, ...(extra ? [extra.id] : [])].sort() : []);
          const renew = { ...event, contractId: "renew" };
          await familyPayment(renew, inv!.id);
          await familyPayment(renew, inv!.id);
          const subs = await tx.select().from(s.subscriptions);
          expect(subs).toHaveLength(extra ? 3 : 2);
          expect(subs.find((x) => x.plan === "pro")?.status).toBe(status);
          const days = (subs.find((x) => x.plan === "dedicated_family")!.periodEnd!.getTime() - Date.now()) / 86400000;
          expect(days).toBeGreaterThan(57);
          expect(days).toBeLessThan(64);
          await tx.insert(s.subscriptions).values({
            userId: user.id, plan: "extra_ip", status: "active", periodEnd, parentContractId: "later-extra",
          });
          Object.assign(env(), { LAVA_MOCK: "0", DEDICATED_AUTOMATION: "1" });
          await finishOrders();
          expect(cancelSubscription).not.toHaveBeenCalled();
          await conn`update dedicated_servers set status='ready' where user_id=${user.id}`;
          await finishOrders();
          await finishOrders();
          expect(cancelSubscription).toHaveBeenCalledTimes(shouldCancel ? (extra ? 2 : 1) : 0);
          if (shouldCancel) expect(cancelSubscription).toHaveBeenCalledWith("pro-contract", user.email);
          const after = await tx.select().from(s.subscriptions);
          expect(after.find(x => x.parentContractId === "later-extra")?.status).toBe("active");
          if (extra) expect(after.find(x => x.id === extra.id)?.status).toBe(shouldCancel ? "cancelled" : "active");
          const previous = after.find(x => x.id === pro!.id)!;
          expect(previous.status).toBe(shouldCancel ? "cancelled" : status);
          expect(previous.periodEnd).toEqual(periodEnd);
          expect(dnsMode(previous.status, previous.periodEnd, 3, new Date())).toBe(state === "expired" ? "plain" : "proxy");
          expect(after.find(x => x.plan === "dedicated_family")?.status).toBe("active");
          throw rollback;
        })
        .catch((err) => {
          if (err !== rollback) throw err;
        });
    } finally {
      family.enabled = enabled;
      family.locations = locations;
      Object.assign(env(), before);
      await client.end();
    }
  },
);

it("reads NetGrid datacenters before activation and enables renewal at creation", async () => {
  const before = { ...env() };
  const request = vi.fn(async (url: RequestInfo | URL, init?: RequestInit) => {
    if (String(url).endsWith("/datacenters")) return Response.json({ data: [{ id: 4, name: "Demo" }] });
    return Response.json({ ...JSON.parse(String(init?.body)), id: 12, status: "ordering", monthly_price: 2.98 });
  });
  try {
    Object.assign(env(), {
      NETGRID_API_KEY: "test",
      NETGRID_CONTRACT_VERIFIED: "0",
      NETGRID_STARTER_ID: "3",
    });
    const provider = new NetGrid(request);
    expect((await provider.datacenters())[0]?.id).toBe(4);
    expect(String(request.mock.calls[0]?.[0])).toMatch(/ext\/datacenters$/);
    await expect(provider.order("pv-12345678-abcdef01", 4)).rejects.toThrow();
    expect(request).toHaveBeenCalledTimes(1);
    env().NETGRID_CONTRACT_VERIFIED = "1";
    expect((await provider.order("pv-12345678-abcdef01", 4)).auto_renew).toBe(true);
    expect(JSON.parse(String(request.mock.calls[1]?.[1]?.body))).toEqual({
      plan_id: 3,
      dc_id: 4,
      os_family_slug: "ubuntu",
      os_item_id: "ubuntu-24.04",
      hostname: "pv-12345678-abcdef01",
      period: 1,
      autorenew: true,
    });
  } finally {
    Object.assign(env(), before);
  }
});
it("decodes the NetGrid monthly inventory and refuses partial pages", async () => {
  const saved = { ...env() };
  try {
    Object.assign(env(), { NETGRID_API_KEY: "test", NETGRID_CONTRACT_VERIFIED: "0" });
    const vps = {
      page: 1,
      total: 1,
      items: [
        {
          id: 1,
          pricelist_name: "Starter - 1 Core",
          price: 1.99,
          period: 1,
          hostname: "demo",
          ip: "192.0.2.1",
          datacenter: "Germany",
          status_label: "Active",
          vm_state: "",
          autoprolong: 1,
          expiredate: "2027-01-01",
        },
      ],
    };
    const provider = new NetGrid(async (url) =>
      Response.json(String(url).endsWith("/vps") ? { vps } : { datacenters: [{ id: 108, name: "Germany", country_code: "de" }] }),
    );
    expect((await provider.list())[0]).toMatchObject({ dc_id: 108, monthly_price: 298, auto_renew: true, status: "active" });
    vps.total = 2;
    await expect(provider.list()).rejects.toThrow("Неполный");
  } finally {
    Object.assign(env(), saved);
  }
});

it("keeps the NetGrid owner code stable across replacements within 20 characters", () => {
  const first = hostname("owner", "one");
  const next = hostname("owner", "two");
  expect(first).toMatch(/^pv-[a-f0-9]{8}-[a-f0-9]{8}$/);
  expect(first.length).toBeLessThanOrEqual(20);
  expect(first.slice(0, 11)).toBe(next.slice(0, 11));
  expect(first).not.toBe(next);
  expect(first).not.toBe(hostname("other", "one"));
});
