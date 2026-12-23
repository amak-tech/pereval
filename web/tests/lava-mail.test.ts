import { it, expect, vi } from "vitest";
import { drizzle } from "drizzle-orm/postgres-js";
import { eq } from "drizzle-orm";
import postgres from "postgres";
import { parseNotice, parseSaleNotice, processNextSale, retryPlan } from "@/jobs/lava-mail";
import { env } from "@/lib/env";
import { db, schema } from "@/lib/db/client";
import { handleFirstPayment, SaleReview } from "@/lib/billing";
import { addPeriod } from "@/lib/subscription";
import * as lava from "@/lib/lava";

vi.mock("@/lib/db/client", async original => ({ ...(await original<typeof import("@/lib/db/client")>()), db: vi.fn() }));
vi.mock("@/lib/bus", () => ({ notify: vi.fn(), CHANNEL_POLICY: "policy", CHANNEL_ACL: "acl" }));

const id = crypto.randomUUID();
const email = `sale-${id}@example.org`;
const link = `<a href="https://app.lava.top/my-sales?record=${id}">Продажи</a>`;
const html = `<p>Покупатель: &nbsp; <a>${email}</a></p><p>Стоимость: &nbsp; <span>RUB 299</span></p>${link}`;
const notice = { invoiceId: id, email, amount: "299", currency: "RUB" };
const mime = (from: string) => Buffer.from([
  "From: lava.top <" + from + ">", "X-Forwarded-To: lava@pereval.top",
  "Subject: =?UTF-8?B?" + Buffer.from("Успешная продажа цифрового продукта 🌠").toString("base64") + "?=",
  "Content-Type: text/html; charset=utf-8", "Content-Transfer-Encoding: base64", "", Buffer.from(html).toString("base64"),
].join("\r\n"));

it("читает исходный MIME после пересылки, отвергает подмены и неоднозначные письма", async () => {
  expect(await parseNotice(mime("noreply@lavatop.app"))).toEqual(notice);
  await expect(parseNotice(mime("noreply@lavatop.app.invalid"))).rejects.toThrow(SaleReview);
  await expect(parseNotice(Buffer.alloc(1024 * 1024 + 1))).rejects.toThrow(SaleReview);
  expect(() => parseSaleNotice(html.replace("app.lava.top", "app.lava.top.invalid"))).toThrow(SaleReview);
  expect(() => parseSaleNotice(html + link.replace(id, crypto.randomUUID()))).toThrow(SaleReview);
  expect(() => parseSaleNotice(html + " Покупатель: x@example.org")).toThrow(SaleReview);
  expect(parseSaleNotice(html.replace("RUB 299", "USD 3,99"))).toMatchObject({ currency: "USD", amount: "3.99" });
});

it("ограничивает повторы, не пишет тело ответа Lava в журнал", () => {
  const err = new lava.LavaError(503, "secret");
  const now = new Date(0);
  expect([1, 2, 3, 4, 5, 6].map(n => retryPlan(n, err, now).retryAt?.getTime())).toEqual(
    [60_000, 300_000, 900_000, 1_800_000, 3_600_000, undefined]);
  expect(retryPlan(1, err, now).error).toBe("Lava HTTP 503");
  expect(retryPlan(1, new SaleReview("проверить"), now).retryAt).toBeNull();
});

it.skipIf(!process.env.DEDICATED_TEST_DATABASE_URL)("сверяет почту, восстанавливает зависшую попытку и зачисляет продажу ровно один раз", async () => {
  const client = postgres(process.env.DEDICATED_TEST_DATABASE_URL!, { max: 1 });
  const before = { ...env() };
  const rollback = new Error("rollback");
  const now = new Date();
  const payment = {
    id, buyer: { email }, datetime: now.toISOString(), status: "COMPLETED", type: "INVOICE",
    receipt: { amount: 299, currency: "RUB" },
    product: { name: "Продление Перевал Pro на 1 месяц", offer: "1 месяц" },
  };
  const sale = vi.spyOn(lava, "getSale").mockResolvedValue(payment);
  try {
    Object.assign(env(), { LAVA_OFFER_ID_PRO_TOPUP: "topup", LAVA_OFFER_ID_PRO: "monthly", LAVA_PRODUCT_ID_PRO: "pro", ADMIN_EMAIL: "admin@example.org" });
    await client.begin(async conn => {
      const adapter = Object.assign(conn, { begin: conn.savepoint, options: client.options }) as unknown as typeof client;
      const tx = drizzle(adapter, { schema });
      vi.mocked(db).mockReturnValue(tx as unknown as ReturnType<typeof db>);
      const events = schema.lavaMailEvents;
      const submit = async (changes: Partial<typeof events.$inferInsert> = {}) => {
        const [queued] = await tx.insert(events).values({
          ...notice, messageId: crypto.randomUUID(), nextAttemptAt: new Date(0), ...changes,
        }).returning();
        await processNextSale();
        return (await tx.select().from(events).where(eq(events.id, queued!.id)))[0]!;
      };
      for (const bad of [
        { ...payment, status: "FAILED" },
        { ...payment, buyer: { email: "wrong@example.org" } },
        { ...payment, datetime: new Date(0).toISOString() },
        { ...payment, product: { ...payment.product, offer: "Семья" } },
        { ...payment, type: "SUBSCRIPTION_FIRST_INVOICE", subscriptionStatus: "ACTIVE",
          product: { name: "Перевал Pro", offer: "Месяц" } },
      ]) {
        sale.mockResolvedValueOnce(bad);
        expect((await submit()).status).toBe("review");
      }
      expect((await submit({ amount: "500" })).status).toBe("review");
      expect((await tx.select().from(schema.users).where(eq(schema.users.email, email)))).toHaveLength(0);
      sale.mockRejectedValueOnce(new lava.LavaError(503, "unavailable"));
      const retry = await submit();
      expect(retry.status).toBe("retry");
      expect(await processNextSale()).toBe(false);
      await tx.update(events).set({ status: "processing", nextAttemptAt: new Date(0) }).where(eq(events.id, retry.id));
      await processNextSale();
      expect(await tx.select().from(events).where(eq(events.id, retry.id))).toMatchObject([{ status: "completed", attempts: 2 }]);
      const [user] = await tx.select().from(schema.users).where(eq(schema.users.email, email));
      const subs = () => tx.select().from(schema.subscriptions).where(eq(schema.subscriptions.userId, user!.id));
      const mails = () => tx.select().from(schema.mailOutbox).where(eq(schema.mailOutbox.to, email));
      expect(await subs()).toMatchObject([{ status: "cancelled", periodEnd: addPeriod(now, "MONTHLY") }]);
      expect(await tx.select().from(schema.accessTokens).where(eq(schema.accessTokens.userId, user!.id))).toHaveLength(1);
      expect(await mails()).toHaveLength(1);
      expect((await submit()).status).toBe("duplicate");
      await handleFirstPayment({ eventType: "payment.success", contractId: id, buyer: { email } });
      expect(await mails()).toHaveLength(1);
      const end = addPeriod(now, "MONTHLY");
      await tx.update(schema.subscriptions).set({ status: "active", periodicity: "MONTHLY" }).where(eq(schema.subscriptions.userId, user!.id));
      const second = crypto.randomUUID();
      sale.mockResolvedValueOnce({ ...payment, id: second });
      expect((await submit({ invoiceId: second })).status).toBe("completed");
      expect(await subs()).toMatchObject([{ status: "active", periodEnd: addPeriod(end, "MONTHLY"), providerPeriodEnd: end }]);
      expect(await mails()).toHaveLength(2);
      expect((await submit({ invoiceId: second })).status).toBe("duplicate");
      throw rollback;
    });
  } catch (err) {
    if (err !== rollback) throw err;
  } finally {
    sale.mockRestore();
    Object.assign(env(), before);
    await client.end();
  }
});
