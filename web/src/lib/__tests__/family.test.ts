import { expect, it, vi } from "vitest";
import { drizzle } from "drizzle-orm/postgres-js";
import postgres from "postgres";
import { db, schema as s } from "../db/client";
import { family } from "../dedicated-access";
import { familyCheckout, familyPayment } from "../family-billing";
import { Cloudflare } from "../cloudflare";
import { NetGrid, forecast, hostname } from "../netgrid";
import { env } from "../env";
vi.mock("../db/client", async (original) => ({ ...(await original<typeof import("../db/client")>()), db: vi.fn() }));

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
it.skipIf(!process.env.DEDICATED_TEST_DATABASE_URL)(
  "deduplicates Family checkout, payment and renewal without cancelling Pro",
  async () => {
    const client = postgres(process.env.DEDICATED_TEST_DATABASE_URL!, { max: 1 });
    const store = drizzle(client, { schema: s }),
      rollback = new Error("rollback");
    const before = { ...env() },
      enabled = family.enabled,
      locations = family.locations;
    try {
      Object.assign(env(), { LAVA_MOCK: "1", DEDICATED_SALES: "1", DEDICATED_SALES_LIMIT: 5, DEDICATED_BETA_EMAILS: "" });
      family.enabled = true;
      family.locations = [{ id: "de", name: "DE" }];
      await store
        .transaction(async (tx) => {
          vi.mocked(db).mockReturnValue(tx as unknown as ReturnType<typeof db>);
          const user = { id: crypto.randomUUID(), email: "buyer@example.org" };
          await tx.insert(s.users).values(user);
          await tx
            .insert(s.domainBlocklistSources)
            .values(["rkn", "mininform"].map((id) => ({ id, version: 1, publishedAt: new Date() })));
          const [pro] = await tx.insert(s.subscriptions).values({ userId: user.id, plan: "pro", status: "active" }).returning();
          const input = { location: "de", currency: "USD" as const, cancelPro: true };
          const order = await familyCheckout(user, input);
          expect((await familyCheckout(user, input)).ref).toBe(order.ref);
          const [inv] = await tx.select().from(s.invoices);
          const event = { eventType: "payment.success", buyer: user, contractId: inv!.id, amount: 14, currency: "USD" };
          await expect(familyPayment({ ...event, amount: 1 })).rejects.toThrow();
          await familyPayment(event);
          await familyPayment(event);
          expect(await tx.select().from(s.dedicatedOperations)).toHaveLength(1);
          expect((await tx.select().from(s.dedicatedOrders))[0]?.cancelAfterReady).toEqual([pro!.id]);
          const renew = { ...event, contractId: "renew" };
          await familyPayment(renew, inv!.id);
          await familyPayment(renew, inv!.id);
          const subs = await tx.select().from(s.subscriptions);
          expect(subs).toHaveLength(2);
          expect(subs.find((x) => x.plan === "pro")?.status).toBe("active");
          const days = (subs.find((x) => x.plan === "dedicated_family")!.periodEnd!.getTime() - Date.now()) / 86400000;
          expect(days).toBeGreaterThan(57);
          expect(days).toBeLessThan(64);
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
