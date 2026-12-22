import { eq, sql } from "drizzle-orm";
import { z } from "zod";
import { db, schema as s } from "./db/client";
import { family, familySalesOpen, plan, queueServer } from "./dedicated-access";
import { starterCost, dataCenters } from "./netgrid";
import { env, isMock } from "./env";
import { HttpError } from "./http";
import { generateAccessToken } from "./crypto";
import { getSetting } from "./settings";
import { firstPeriodEnd, renewedPeriodEnd } from "./subscription";
import * as lava from "./lava";

const prices = { RUB: 1190, USD: 14 };
const choice = z.object({ location: z.string(), cancel: z.array(z.string()) });
export async function renewableProIds(userId: string, store: Pick<ReturnType<typeof db>, "execute"> = db()) {
  const rows = await store.execute(sql`select id from subscriptions where user_id=${userId}
    and plan in ('pro','extra_ip') and provider='lava' and status in ('active','past_due')
    and cancelled_at is null and nullif(parent_contract_id,'') is not null`);
  return rows.map(row => String(row.id));
}

function paymentUnavailable() {
  return new HttpError(503, "Оплата через Lava временно недоступна. Попробуйте позже.", "lava_unavailable");
}

function handleLavaError(error: unknown): never {
  console.error("[dedicated] lava.top:", error instanceof lava.LavaError ? error.status : "invalid response or network error");
  throw paymentUnavailable();
}

export async function familyCheckout(
  user: { id: string; email: string },
  input: { location: string; currency: keyof typeof prices; cancelPro: boolean },
) {
  const e = env(),
    mock = isMock() && e.NODE_ENV !== "production";
  const unavailable = () => new HttpError(503, "Подключение Dedicated временно недоступно. Попробуйте позже.");
  const locationUnavailable = () => new HttpError(409, "В этой стране сейчас нет свободных серверов. Выберите другую страну.", "location_unavailable");
  if (!familySalesOpen(user.email)) throw unavailable();
  if (!family.locations.some((l) => l.id === input.location)) throw locationUnavailable();
  const offerId = e.LAVA_OFFER_ID_DEDICATED || "mock-family";
  let capacity = Infinity;
  if (!mock) {
    const state = await getSetting<{ at: number; available: number[]; level: string; balance: number; due7: number }>("netgrid");
    if (
      isMock() ||
      !family.domain ||
      !state ||
      Date.now() - state.at > 1800000 ||
      state.level === "critical" ||
      [e.DEDICATED_AUTOMATION, e.NETGRID_CONTRACT_VERIFIED, e.DEDICATED_ACCEPT_ACME_TERMS, e.DEDICATED_ACME_PRODUCTION].some(
        (v) => v !== "1",
      ) ||
      ![
        e.LAVA_API_KEY,
        e.LAVA_WEBHOOK_KEY,
        e.CF_DNS_TOKEN,
        e.CF_ZONE_ID,
        e.NETGRID_API_KEY,
        e.DEDICATED_ACME_EMAIL,
        e.DEDICATED_ACME_KEY_B64,
        e.DEDICATED_SSH_KEY_B64,
        e.LAVA_OFFER_ID_DEDICATED,
        e.LAVA_PRODUCT_ID_DEDICATED,
      ].every(Boolean)
    )
      throw unavailable();
    if (!state.available.includes(dataCenters[input.location]!)) throw locationUnavailable();
    capacity = Math.floor((state.balance - state.due7) / starterCost);
    const product = (await lava.getProducts().catch(handleLavaError)).items.find((p) => p.id === e.LAVA_PRODUCT_ID_DEDICATED);
    if (
      !product?.offers
        ?.find((o) => o.id === offerId)
        ?.prices.some((p) => p.currency === input.currency && p.amount === prices[input.currency] && p.periodicity === "MONTHLY")
    )
      throw paymentUnavailable();
  }
  return db().transaction(async (tx) => {
    await tx.execute(sql`select pg_advisory_xact_lock(7614532)`);
    const [check] = await tx.execute(sql`select
 (select count(*) from domain_blocklist_sources where id in ('rkn','mininform') and published_at is not null) as sources,
 exists(select from subscriptions where user_id=${user.id} and plan='dedicated_family' and status in ('active','cancelled','past_due') and period_end>now()) as subscribed,
 (select count(distinct user_id) from subscriptions where plan='dedicated_family' and status in ('active','cancelled','past_due') and period_end>now()) as used,
 exists(select from dedicated_servers d where d.user_id=${user.id} and
 (d.status in ('suspended','error','provisioning') or exists(select from dedicated_instances i where i.server_id=d.id and i.status not in ('deleted','released') and (d.location<>${input.location} or i.status='releasing')))) as conflict,
 (select count(*) from dedicated_servers where status in ('provisioning','pending')) as waiting,
 (select count(*) from invoices where kind='dedicated_family' and status not in ('completed','failed','cancelled') and created_at>now()-interval '30 minutes') as reserved`);
    if (check?.conflict) throw new HttpError(409, "Проверьте состояние сервера и прежнюю страну в кабинете.");
    if (check?.subscribed) throw new HttpError(409, "У вас уже есть Dedicated.");
    const [recent] = await tx.execute(
      sql`select * from invoices where user_id=${user.id} and kind='dedicated_family' and status not in ('completed','failed','cancelled') and created_at>now()-interval '30 minutes'`,
    );
    if (recent) {
      if (
        recent.currency !== input.currency ||
        (recent.raw as typeof input).location !== input.location ||
        (recent.raw as typeof input).cancelPro !== input.cancelPro
      )
        throw new HttpError(409, "Уже создан счёт с другими параметрами. Повторите через 30 минут.");
      return { paymentUrl: recent.payment_url, ref: recent.ref };
    }
    const reserved = Number(check?.reserved);
    if (Number(check?.used) + reserved >= e.DEDICATED_SALES_LIMIT)
      throw new HttpError(409, "Все места Dedicated заняты. Подключение временно закрыто во всех странах.", "dedicated_full");
    if (Number(check?.waiting) + reserved >= capacity || Number(check?.sources) !== 2)
      throw unavailable();
    const cancel = input.cancelPro ? await renewableProIds(user.id, tx) : [];
    const ref = crypto.randomUUID(),
      url = e.PUBLIC_ORIGIN + "/account/pay?ref=" + ref;
    const invoice = await lava.createInvoice({
      offerId,
      email: user.email,
      currency: input.currency,
      periodicity: "MONTHLY",
      buyerLanguage: "RU",
      paymentMethod: lava.paymentMethodFor(input.currency),
      returnUrls: { success: url + "&result=success", cancel: url + "&result=cancel", failure: url + "&result=failure" },
    }).catch(handleLavaError);
    if (
      !invoice.paymentUrl ||
      (invoice.amountTotal &&
        (invoice.amountTotal.amount !== prices[input.currency] || invoice.amountTotal.currency !== input.currency))
    )
      throw paymentUnavailable();
    await tx.insert(s.invoices).values({
      id: invoice.id,
      email: user.email,
      userId: user.id,
      ref,
      status: "new",
      currency: input.currency,
      amount: String(prices[input.currency]),
      kind: plan,
      paymentUrl: invoice.paymentUrl,
      raw: { ...input, cancel },
    });
    return { paymentUrl: invoice.paymentUrl, ref };
  });
}

export async function familyPayment(d: lava.WebhookFlat, parent = d.contractId) {
  return db().transaction(async (tx) => {
    const [inv] = await tx.select().from(s.invoices).where(eq(s.invoices.id, parent)).for("update");
    if (!inv?.userId || inv.kind !== plan || inv.status === "refunded") throw Error("Нужна сверка заказа Dedicated");
    if (d.currency !== inv.currency || d.amount !== Number(inv.amount)) throw Error("Проверьте сумму Dedicated");
    const uid = inv.userId,
      at = new Date(d.timestamp ?? Date.now());
    await tx.execute(sql`select id from users where id=${uid} for update`);
    if (parent !== d.contractId) {
      if (!inv.subscriptionId) throw Error("Нет подписки Dedicated");
      const [sub] = await tx.select().from(s.subscriptions).where(eq(s.subscriptions.id, inv.subscriptionId)).for("update");
      if (!sub || sub.plan !== plan) throw Error("Нет подписки Dedicated");
      const [added] = await tx
        .insert(s.invoices)
        .values({
          id: d.contractId,
          ref: crypto.randomUUID(),
          userId: uid,
          email: inv.email,
          subscriptionId: sub.id,
          kind: "renewal",
          amount: inv.amount,
          currency: inv.currency,
          status: "completed",
        })
        .onConflictDoUpdate({
          target: s.invoices.id,
          set: { status: "completed" },
          setWhere: sql`invoices.status='failed' and invoices.subscription_id=${sub.id}`,
        })
        .returning();
      if (!added) return;
      await tx
        .update(s.subscriptions)
        .set({
          status: sub.cancelledAt ? "cancelled" : "active",
          periodEnd: renewedPeriodEnd(sub.periodEnd, at, "MONTHLY"),
          lastEventAt: at,
          updatedAt: new Date(),
        })
        .where(eq(s.subscriptions.id, sub.id));
    } else {
      if (inv.subscriptionId) return;
      const { location, cancel } = choice.parse(inv.raw);
      const [other] = await tx.execute(
        sql`select id from subscriptions where user_id=${uid} and plan='dedicated_family' and status in ('active','cancelled') and period_end>now()`,
      );
      if (other) throw Error("Повторная покупка Dedicated требует сверки");
      const [sub] = await tx
        .insert(s.subscriptions)
        .values({
          userId: uid,
          plan,
          parentContractId: parent,
          offerId: env().LAVA_OFFER_ID_DEDICATED,
          currency: inv.currency,
          periodicity: "MONTHLY",
          status: "active",
          startedAt: at,
          periodEnd: firstPeriodEnd(at, "MONTHLY"),
          lastEventAt: at,
        })
        .returning();
      await tx.update(s.invoices).set({ status: "completed", subscriptionId: sub!.id }).where(eq(s.invoices.id, parent));
      await tx
        .insert(s.dedicatedServers)
        .values({ userId: uid, location, slug: generateAccessToken().slice(0, 12) })
        .onConflictDoNothing();
      const [server] = await tx.select().from(s.dedicatedServers).where(eq(s.dedicatedServers.userId, uid)).for("update");
      await tx
        .insert(s.dedicatedOrders)
        .values({ invoiceId: parent, serverId: server!.id, subscriptionId: sub!.id, location, cancelAfterReady: cancel });
      if (server!.status === "expired") {
        const [live] = await tx.execute(
          sql`select id from dedicated_instances where server_id=${server!.id} and status not in ('deleted','released')`,
        );
        if (!live) {
          await tx.execute(
            sql`update dedicated_servers set status='pending',retain_until=null,location=${location},config_version=config_version+1 where id=${server!.id}`,
          );
          server!.status = "pending";
          server!.configVersion++;
        }
      }
      if (server!.status === "pending" && family.locations.some((l) => l.id === location))
        await queueServer(tx, server!, location);
    }
    await tx.execute(sql`update dedicated_servers set config_version=config_version+1 where user_id=${uid}`);
    await tx.insert(s.mailOutbox).values({
      to: inv.email,
      subject: "Перевал Dedicated · оплата получена",
      text: "Статус сервера и настройки доступны в кабинете " + env().PUBLIC_ORIGIN + "/account/dedicated",
    });
  });
}
