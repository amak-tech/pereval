import { expect, it, vi } from "vitest";
import { drizzle } from "drizzle-orm/postgres-js";
import postgres from "postgres";
import { eq } from "drizzle-orm";
import { processWebhook } from "@/lib/billing";
import { db, sql, schema } from "@/lib/db/client";
import { env } from "@/lib/env";
import * as lava from "@/lib/lava";

vi.mock("@/lib/db/client", async (original) => ({
  ...(await original<typeof import("@/lib/db/client")>()), db: vi.fn(), sql: vi.fn(),
}));
vi.mock("@/lib/bus", () => ({ notify: vi.fn(), CHANNEL_POLICY: "policy", CHANNEL_ACL: "acl" }));

it.skipIf(!process.env.DEDICATED_TEST_DATABASE_URL).each([false, true])(
  "создаёт аккаунт, DNS-токен и письмо ровно один раз для прямого Pro, monthly=%s", async (monthly) => {
    const client = postgres(process.env.DEDICATED_TEST_DATABASE_URL!, { max: 1 });
    const rollback = new Error("rollback");
    const before = { ...env() };
    const id = crypto.randomUUID();
    const email = `direct-${crypto.randomUUID()}@example.org`;
    const now = new Date();
    const sale = vi.spyOn(lava, "getSale");
    const payment = {
      id, buyer: { email: email.toUpperCase() }, datetime: now.toISOString(), status: "COMPLETED",
      type: monthly ? "SUBSCRIPTION_FIRST_INVOICE" : "INVOICE",
      receipt: { amount: 299, currency: "RUB" },
      product: monthly ? { name: "Перевал Pro", offer: "Месяц" } : { name: "Продление Перевал Pro на 1 месяц", offer: "1 месяц" },
      subscriptionStatus: monthly ? "ACTIVE" : null, parentInvoice: monthly ? { id } : null,
    };
    try {
      Object.assign(env(), {
        LAVA_WEBHOOK_KEY: "test-key", LAVA_WEBHOOK_IP_MODE: "off", LAVA_MOCK: "1",
        LAVA_OFFER_ID_PRO: "pro", LAVA_OFFER_ID_PRO_TOPUP: "month",
        LAVA_PRODUCT_ID_PRO: "shared", LAVA_PRODUCT_ID_EXTRA_IP: "shared", LAVA_PRODUCT_ID_DEDICATED: "shared",
      });
      await client.begin(async (conn) => {
        const adapter = Object.assign(conn, { begin: conn.savepoint, options: client.options }) as unknown as typeof client;
        const tx = drizzle(adapter, { schema });
        vi.mocked(sql).mockReturnValue(adapter);
        vi.mocked(db).mockReturnValue(tx as unknown as ReturnType<typeof db>);
        const users = () => tx.select().from(schema.users).where(eq(schema.users.email, email));
        const hook = (contractId = id) => processWebhook(JSON.stringify({
          contractId, eventType: "payment.success", status: monthly ? "subscription-active" : "completed",
          parentContractId: monthly ? contractId : null, product: { id: monthly ? "shared" : "mock-product-topup" },
          amount: 299, currency: "RUB", buyer: { email: " " + email.toUpperCase() + " " }, timestamp: payment.datetime,
        }), new Headers({ "x-api-key": "test-key" }), "127.0.0.1");
        if (monthly) {
          const failedId = crypto.randomUUID();
          sale.mockResolvedValueOnce({ ...payment, id: failedId, status: "FAILED", parentInvoice: null });
          expect(await hook(failedId)).toMatchObject({ handled: "error:payment.success" });
          const otherId = crypto.randomUUID();
          sale.mockResolvedValueOnce({ ...payment, id: otherId, parentInvoice: null, product: { ...payment.product, offer: "Семья" } });
          expect(await hook(otherId)).toMatchObject({ handled: "error:payment.success" });
          expect(await users()).toHaveLength(0);
          sale.mockResolvedValue(payment);
        }
        expect(await hook()).toMatchObject({ handled: "payment.success" });
        expect(await hook()).toMatchObject({ duplicate: true });
        const rows = await users();
        expect(rows).toHaveLength(1);
        const uid = rows[0]!.id;
        expect(await tx.select().from(schema.usersMeta).where(eq(schema.usersMeta.userId, uid))).toHaveLength(1);
        const subs = await tx.select().from(schema.subscriptions).where(eq(schema.subscriptions.userId, uid));
        expect(subs).toHaveLength(1);
        expect(subs[0]).toMatchObject({ plan: "pro", status: monthly ? "active" : "cancelled", parentContractId: monthly ? id : null });
        expect(await tx.select().from(schema.invoices).where(eq(schema.invoices.id, id))).toMatchObject([
          { userId: uid, email, subscriptionId: subs[0]!.id, status: "completed" },
        ]);
        expect(await tx.select().from(schema.accessTokens).where(eq(schema.accessTokens.userId, uid))).toHaveLength(1);
        expect(await tx.select().from(schema.mailOutbox).where(eq(schema.mailOutbox.to, email))).toMatchObject([
          { text: expect.stringContaining("/account/verify") },
        ]);
        throw rollback;
      });
    } catch (err) {
      if (err !== rollback) throw err;
    } finally {
      sale.mockRestore();
      Object.assign(env(), before);
      await client.end();
    }
  },
);
