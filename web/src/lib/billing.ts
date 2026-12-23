import { familyPayment } from "./family-billing";
import { and, desc, eq, gt, inArray, lt, or } from "drizzle-orm";
import { db, schema } from "@/lib/db/client";
import { env, isMock } from "@/lib/env";
import { emailSchema, HttpError } from "@/lib/http";
import { ensureUserByEmail, createLoginLink } from "@/lib/auth-core";
import * as lava from "@/lib/lava";
import { enqueueAdminMail, enqueueMail } from "@/lib/mail";
import {
  adminAlertMail,
  adminPaymentMail,
  cancelledMail,
  expiredMail,
  expiringSoonMail,
  onboardingMail,
  pastDueMail,
  renewedMail,
} from "@/lib/mail-templates";
import { accessUntil, advancePrepaidEnd, firstPeriodEnd, renewedPeriodEnd, shouldExpire } from "@/lib/subscription";
import { bumpPolicyVersion, POLICY_VERSION_KEY } from "@/lib/policy";
import { bumpAclVersion, ACL_VERSION_KEY } from "@/lib/acl";
import { generateAccessToken, sha256Hex } from "@/lib/crypto";
import { CHANNEL_ACL, CHANNEL_POLICY, notify } from "@/lib/bus";
import { getSetting, setSetting, incrementSetting } from "@/lib/settings";
import { parseWebhook, verifyWebhookAuth, type ParsedEvent } from "@/lib/lava-webhook";

export { parseWebhook, verifyWebhookAuth };
import type { InvoiceKind, SubscriptionStatus } from "@/lib/db/schema";

/** Биллинг Перевал Pro поверх lava.top: checkout, вебхуки, сверка, отмена. */

export type Plans = {
  pro: Partial<Record<lava.Currency, number>>;
  extraIp: Partial<Record<lava.Currency, number>>;
  proTopup: Partial<Record<lava.Currency, number>>;
  extraIpTopup: Partial<Record<lava.Currency, number>>;
  fetchedAt: string;
};

const PLANS_KEY = "lava_plans";
const PLANS_TTL_MS = 10 * 60_000;

function normalizePlans(p: Partial<Plans> | null): Plans | null {
  if (!p) return null;
  return {
    pro: p.pro ?? {},
    extraIp: p.extraIp ?? {},
    proTopup: p.proTopup ?? {},
    extraIpTopup: p.extraIpTopup ?? {},
    fetchedAt: p.fetchedAt ?? new Date(0).toISOString(),
  };
}

export async function getPlans(force = false): Promise<Plans> {
  const cached = normalizePlans(await getSetting<Partial<Plans>>(PLANS_KEY));
  if (!force && cached && Date.now() - new Date(cached.fetchedAt).getTime() < PLANS_TTL_MS) return cached;
  try {
    const products = await lava.getProducts();
    const e = env();
    const prices: Partial<Record<lava.Currency, number>> = {};
    const extraIp: Partial<Record<lava.Currency, number>> = {};
    const proTopup: Partial<Record<lava.Currency, number>> = {};
    const extraIpTopup: Partial<Record<lava.Currency, number>> = {};
    for (const p of products.items) {
      for (const offer of p.offers ?? []) {
        const isProProduct = !e.LAVA_PRODUCT_ID_PRO || p.id === e.LAVA_PRODUCT_ID_PRO || (p.offers ?? []).some((o) => o.id === e.LAVA_OFFER_ID_PRO);
        const isProOffer = offer.id !== e.LAVA_OFFER_ID_DEDICATED && isProProduct && (!e.LAVA_OFFER_ID_PRO || offer.id === e.LAVA_OFFER_ID_PRO);
        const isExtraOffer = Boolean(e.LAVA_OFFER_ID_EXTRA_IP && offer.id === e.LAVA_OFFER_ID_EXTRA_IP);
        const isTopupOffer = Boolean(e.LAVA_OFFER_ID_PRO_TOPUP && offer.id === e.LAVA_OFFER_ID_PRO_TOPUP);
        const isExtraTopupOffer = Boolean(e.LAVA_OFFER_ID_EXTRA_IP_TOPUP && offer.id === e.LAVA_OFFER_ID_EXTRA_IP_TOPUP);
        for (const price of offer.prices) {
          if (price.amount == null) continue;
          if (price.currency !== "RUB" && price.currency !== "USD" && price.currency !== "EUR") continue;
          const per = price.periodicity ?? "MONTHLY";
          if (isProOffer && per === "MONTHLY") prices[price.currency] = price.amount;
          if (isExtraOffer && per === "MONTHLY") extraIp[price.currency] = price.amount;
          if (isTopupOffer && per === "ONE_TIME") proTopup[price.currency] = price.amount;
          if (isExtraTopupOffer && per === "ONE_TIME") extraIpTopup[price.currency] = price.amount;
        }
      }
    }
    const plans: Plans = { pro: prices, extraIp, proTopup, extraIpTopup, fetchedAt: new Date().toISOString() };
    const hasAny =
      Object.keys(prices).length > 0 ||
      Object.keys(extraIp).length > 0 ||
      Object.keys(proTopup).length > 0 ||
      Object.keys(extraIpTopup).length > 0;
    if (hasAny) await setSetting(PLANS_KEY, plans);
    return hasAny ? plans : (cached ?? plans);
  } catch (err) {
    console.warn(`[billing] не удалось получить цены lava.top: ${(err as Error)?.message ?? err}`);
    return cached ?? { pro: {}, extraIp: {}, proTopup: {}, extraIpTopup: {}, fetchedAt: new Date(0).toISOString() };
  }
}

// ---------------------------------------------------------------- checkout

export type CheckoutKind = "pro" | "extra_ip" | "topup" | "extra_ip_topup";
export type CheckoutInput = { email: string; currency: "RUB" | "USD"; kind?: CheckoutKind; subscriptionId?: string; utm?: Record<string, string> };

const SUB_RANK: Record<SubscriptionStatus, number> = { active: 5, past_due: 4, cancelled: 3, pending: 2, expired: 1 };

export async function checkout(input: CheckoutInput): Promise<{ paymentUrl: string; ref: string; invoiceId: string }> {
  const e = env();
  const kind: CheckoutKind = input.kind ?? "pro";
  const user = await ensureUserByEmail(input.email);
  const now = new Date();

  let offerId = e.LAVA_OFFER_ID_PRO || "mock-offer";
  let periodicity: lava.Periodicity = "MONTHLY";
  let invoiceKind: InvoiceKind = "first";
  let subscriptionId: string | null = null;

  if (kind === "pro") {
    const active = await db()
      .select()
      .from(schema.subscriptions)
      .where(and(eq(schema.subscriptions.userId, user.id), eq(schema.subscriptions.plan, "pro"), inArray(schema.subscriptions.status, ["active", "past_due"])))
      .limit(1);
    if (active.length) {
      throw new HttpError(409, "У этого email уже есть активная подписка. Войдите в кабинет, чтобы управлять ею.", "already_active");
    }
  } else if (kind === "extra_ip") {
    if (!e.LAVA_OFFER_ID_EXTRA_IP && !isMock()) {
      throw new HttpError(400, "Покупка дополнительных IP пока не настроена.", "not_configured");
    }
    const proSubs = await db()
      .select()
      .from(schema.subscriptions)
      .where(and(eq(schema.subscriptions.userId, user.id), eq(schema.subscriptions.plan, "pro"), inArray(schema.subscriptions.status, ["active", "past_due", "cancelled"])));
    const hasActivePro = proSubs.some((s) => accessUntil(s.status, s.periodEnd, e.GRACE_DAYS) !== null && (accessUntil(s.status, s.periodEnd, e.GRACE_DAYS)!.getTime() > now.getTime()));
    if (!hasActivePro) {
      throw new HttpError(409, "Для покупки дополнительных IP нужна активная подписка Pro.", "no_pro_subscription");
    }
    offerId = e.LAVA_OFFER_ID_EXTRA_IP || "mock-offer-extra-ip";
    periodicity = "MONTHLY";
    invoiceKind = "extra_ip";
  } else if (kind === "extra_ip_topup") {
    if (!e.LAVA_OFFER_ID_EXTRA_IP_TOPUP && !isMock()) {
      throw new HttpError(400, "Досрочное продление дополнительных IP пока не настроено.", "not_configured");
    }
    const extraSubs = await db()
      .select()
      .from(schema.subscriptions)
      .where(
        input.subscriptionId
          ? and(
              eq(schema.subscriptions.id, input.subscriptionId),
              eq(schema.subscriptions.userId, user.id),
              eq(schema.subscriptions.plan, "extra_ip"),
              inArray(schema.subscriptions.status, ["active", "past_due", "cancelled"]),
            )
          : and(
              eq(schema.subscriptions.userId, user.id),
              eq(schema.subscriptions.plan, "extra_ip"),
              inArray(schema.subscriptions.status, ["active", "past_due", "cancelled"]),
            ),
      );
    const target = extraSubs.sort((a, b) => SUB_RANK[b.status] - SUB_RANK[a.status] || b.updatedAt.getTime() - a.updatedAt.getTime())[0];
    if (!target) {
      throw new HttpError(409, "Нет подписки на дополнительные IP для продления.", "no_extra_ip_subscription");
    }
    offerId = e.LAVA_OFFER_ID_EXTRA_IP_TOPUP || "mock-offer-extra-ip-topup";
    periodicity = "ONE_TIME";
    invoiceKind = "extra_ip_topup";
    subscriptionId = target.id;
  } else {
    if (!e.LAVA_OFFER_ID_PRO_TOPUP && !isMock()) {
      throw new HttpError(400, "Досрочное продление пока не настроено.", "not_configured");
    }
    const proSubs = await db()
      .select()
      .from(schema.subscriptions)
      .where(and(eq(schema.subscriptions.userId, user.id), eq(schema.subscriptions.plan, "pro"), inArray(schema.subscriptions.status, ["active", "past_due", "cancelled"])));
    const target = proSubs.sort((a, b) => SUB_RANK[b.status] - SUB_RANK[a.status] || b.updatedAt.getTime() - a.updatedAt.getTime())[0];
    if (!target) {
      throw new HttpError(409, "Нет подписки Pro для продления.", "no_pro_subscription");
    }
    offerId = e.LAVA_OFFER_ID_PRO_TOPUP || "mock-offer-topup";
    periodicity = "ONE_TIME";
    invoiceKind = "topup";
    subscriptionId = target.id;
  }

  // живой неоплаченный инвойс (< 1 ч) того же типа — возвращаем ту же ссылку, не плодим счета
  const recentConds = [
    eq(schema.invoices.userId, user.id),
    eq(schema.invoices.status, "new"),
    eq(schema.invoices.kind, invoiceKind),
    eq(schema.invoices.currency, input.currency),
    gt(schema.invoices.createdAt, new Date(Date.now() - 3_600_000)),
  ];
  if (subscriptionId) recentConds.push(eq(schema.invoices.subscriptionId, subscriptionId));
  const [recent] = await db()
    .select()
    .from(schema.invoices)
    .where(and(...recentConds))
    .orderBy(desc(schema.invoices.createdAt))
    .limit(1);
  if (recent?.paymentUrl) return { paymentUrl: recent.paymentUrl, ref: recent.ref, invoiceId: recent.id };

  const ref = crypto.randomUUID();
  const payBase = `${e.PUBLIC_ORIGIN}/account/pay?ref=${ref}`;
  let created: Awaited<ReturnType<typeof lava.createInvoice>>;
  try {
    created = await lava.createInvoice({
      email: user.email,
      offerId,
      currency: input.currency,
      periodicity,
      paymentMethod: lava.paymentMethodFor(input.currency),
      buyerLanguage: "RU",
      clientUtm: input.utm,
      returnUrls: { success: `${payBase}&result=success`, failure: `${payBase}&result=failure`, cancel: `${payBase}&result=cancel` },
    });
  } catch (err) {
    // 4xx от lava.top — ошибка данных покупателя (например, email владельца магазина), а не наша: отвечаем 400 с объяснением
    if (err instanceof lava.LavaError && err.status >= 400 && err.status < 500 && err.status !== 401 && err.status !== 403) {
      console.warn(`[billing] lava.top отклонил счёт для ${user.email}: ${err.message}`);
      throw new HttpError(400, lava.describeInvoiceRejection(err.body), "lava_rejected");
    }
    throw err;
  }
  if (!created.paymentUrl) throw new HttpError(502, "Платёжная система не вернула ссылку на оплату. Попробуйте позже.", "no_payment_url");
  await db().insert(schema.invoices).values({
    id: created.id,
    ref,
    email: user.email,
    userId: user.id,
    subscriptionId,
    kind: invoiceKind,
    status: created.status || "new",
    amount: created.amountTotal ? String(created.amountTotal.amount) : null,
    currency: created.amountTotal?.currency ?? input.currency,
    paymentUrl: created.paymentUrl,
    raw: { ...(created as object), periodicity },
  });
  return { paymentUrl: created.paymentUrl, ref, invoiceId: created.id };
}

// ---------------------------------------------------------------- вебхуки

export type WebhookResult = { ok: true; duplicate?: boolean; handled?: string } | { ok: false; status: number; message: string };

export async function processWebhook(rawBody: string, headers: Headers, sourceIp: string): Promise<WebhookResult> {
  const auth = verifyWebhookAuth(headers, sourceIp);
  if (!auth.ok) {
    const t = adminAlertMail("Вебхук lava.top отклонён", `Причина: ${auth.reason}\nIP: ${sourceIp}\nТело: ${rawBody.slice(0, 500)}`);
    await enqueueAdminMail(t.subject, t.text, t.html).catch(() => undefined);
    return { ok: false, status: 401, message: auth.reason ?? "unauthorized" };
  }
  let parsedBody: unknown;
  try {
    parsedBody = JSON.parse(rawBody);
  } catch {
    return { ok: false, status: 400, message: "bad json" };
  }
  const ev = parseWebhook(parsedBody);
  const hash = sha256Hex(rawBody);
  const contractId = ev?.kind === "flat" ? ev.data.contractId : ev?.kind === "envelope" ? String(ev.data.data["contract_id"] ?? ev.data.event_id) : null;
  const inserted = await db()
    .insert(schema.webhookEvents)
    .values({ bodySha256: hash, eventType: ev?.type ?? "unknown", contractId, payload: parsedBody as object })
    .onConflictDoNothing()
    .returning({ id: schema.webhookEvents.id });
  const row = inserted[0];
  if (!row) return { ok: true, duplicate: true };
  if (!ev) {
    await db().update(schema.webhookEvents).set({ processedAt: new Date(), error: "unknown format" }).where(eq(schema.webhookEvents.id, row.id));
    return { ok: true, handled: "ignored" };
  }
  try {
    await dispatchEvent(ev);
    await db().update(schema.webhookEvents).set({ processedAt: new Date() }).where(eq(schema.webhookEvents.id, row.id));
    return { ok: true, handled: ev.type };
  } catch (err) {
    const msg = String((err as Error)?.message ?? err).slice(0, 500);
    await db().update(schema.webhookEvents).set({ processedAt: new Date(), error: msg }).where(eq(schema.webhookEvents.id, row.id));
    const t = adminAlertMail(`Ошибка обработки вебхука ${ev.type}`, `${msg}\n\n${rawBody.slice(0, 1000)}`);
    await enqueueAdminMail(t.subject, t.text, t.html).catch(() => undefined);
    // 200, чтобы lava.top не ретраила бесконечно: событие сохранено, можно переиграть вручную
    return { ok: true, handled: `error:${ev.type}` };
  }
}

async function dispatchEvent(ev: ParsedEvent): Promise<void> {
  if (ev.kind === "envelope") {
    if (ev.type === "refund.success" || ev.type === "chargeback.initiated") return handleRefundOrChargeback(ev.data);
    console.warn(`[lava-webhook] неизвестный envelope-тип ${ev.type}`);
    return;
  }
  const d = ev.data;
  switch (ev.type) {
    case "payment.success":
      return d.parentContractId && d.parentContractId !== d.contractId ? handleRenewalSuccess(d) : handleFirstPayment(d);
    case "subscription.recurring.payment.success":
      return handleRenewalSuccess(d);
    case "subscription.recurring.payment.failed":
      return handleRenewalFailed(d);
    case "payment.failed":
      return handlePaymentFailed(d);
    case "subscription.cancelled":
      return handleCancelled(d);
    default:
      console.warn(`[lava-webhook] неизвестный тип ${ev.type}`);
  }
}

function eventTime(d: lava.WebhookFlat): Date {
  const t = d.timestamp ? new Date(d.timestamp) : new Date();
  return Number.isNaN(t.getTime()) ? new Date() : t;
}

async function findSubscriptionByParent(parentContractId: string) {
  const [s] = await db().select().from(schema.subscriptions).where(eq(schema.subscriptions.parentContractId, parentContractId)).limit(1);
  return s ?? null;
}

async function adminPayment(d: lava.WebhookFlat, ok: boolean, title: string, before: string | null, after: string | null, note?: string, tx?: BillingTx) {
  const t = adminPaymentMail({
    ok,
    title,
    email: d.buyer.email,
    amount: d.amount != null ? String(d.amount) : "?",
    currency: d.currency ?? "",
    eventType: d.eventType,
    contractId: d.contractId,
    parentContractId: d.parentContractId ?? null,
    statusBefore: before,
    statusAfter: after,
    errorMessage: d.errorMessage ?? null,
    note,
  });
  await enqueueAdminMail(t.subject, t.text, t.html, d.buyer.email, tx);
}

type BillingTx = Parameters<Parameters<ReturnType<typeof db>["transaction"]>[0]>[0];

// Вебхук, проверка со страницы оплаты и другой платёж одного клиента могут прийти одновременно.
async function lockPro(tx: BillingTx, userId: string) {
  await tx.select({ id: schema.users.id }).from(schema.users).where(eq(schema.users.id, userId)).for("no key update");
  const rows = await tx.select().from(schema.subscriptions)
    .where(and(eq(schema.subscriptions.userId, userId), eq(schema.subscriptions.plan, "pro"))).for("update");
  return rows.sort((a, b) => SUB_RANK[b.status] - SUB_RANK[a.status] ||
    (b.periodEnd?.getTime() ?? 0) - (a.periodEnd?.getTime() ?? 0));
}

async function alreadyProcessed(tx: BillingTx, id: string) {
  const [invoice] = await tx.select({ status: schema.invoices.status }).from(schema.invoices).where(eq(schema.invoices.id, id)).limit(1);
  return invoice && ["completed", "duplicate", "refunded"].includes(invoice.status);
}

/** Точечная сверка старых покупок до первого автоматического списания по новому контракту. */
export async function repairProTopup(userId: string, admin: string, apply = false, confirmation?: { revision: string; adminId: string | null }) {
  const result = await db().transaction(async (tx) => {
    const rows = await lockPro(tx, userId);
    const live = rows.filter((s) => s.status === "active" || s.status === "past_due");
    const active = live[0];
    if (live.length !== 1 || !active?.startedAt || !active.periodEnd || active.providerPeriodEnd ||
        active.provider !== "lava" || !active.parentContractId || active.periodicity !== "MONTHLY") return null;
    const { startedAt, periodEnd } = active;
    const previous = rows.filter((s) => s.status === "cancelled" && s.periodEnd && s.periodEnd > startedAt);
    const old = previous[0];
    if (previous.length !== 1 || !old?.periodEnd || !old.startedAt || old.startedAt >= startedAt) return null;
    // Пропускаем неоднозначные случаи, в том числе возможную ручную компенсацию.
    if (Math.abs(periodEnd.getTime() - firstPeriodEnd(startedAt, "MONTHLY").getTime()) > 60_000) return null;
    const paid = await tx.select().from(schema.invoices).where(and(
      eq(schema.invoices.userId, userId), inArray(schema.invoices.subscriptionId, [old.id, active.id]),
      eq(schema.invoices.status, "completed"),
    ));
    const current = paid.filter((i) => i.subscriptionId === active.id);
    const topups = paid.filter((i) => i.subscriptionId === old.id && i.kind === "topup");
    if (!topups.length || current.length !== 1 || current[0]?.kind !== "first" || current[0].id !== active.parentContractId) return null;
    const end = renewedPeriodEnd(old.periodEnd, startedAt, active.periodicity);
    if (end <= periodEnd || end <= new Date()) return null;
    const report = {
      previous: old.id, active: active.id, topups: topups.map((i) => i.id).sort(),
      invoice: current[0].id, paidUntil: old.periodEnd, providerPeriodEnd: periodEnd, correctedEnd: end,
    };
    const revision = sha256Hex(JSON.stringify([userId, active.status, report]));
    if (confirmation && confirmation.revision !== revision) {
      throw new HttpError(409, "Данные подписки изменились. Проверьте платежи заново.", "stale_topup");
    }
    if (apply) {
      await tx.update(schema.subscriptions).set({ periodEnd: end, providerPeriodEnd: periodEnd, updatedAt: new Date() })
        .where(eq(schema.subscriptions.id, active.id));
      await tx.update(schema.subscriptions).set({ status: "expired", updatedAt: new Date() }).where(eq(schema.subscriptions.id, old.id));
      await tx.insert(schema.auditLog).values({
        userId: confirmation?.adminId ?? null, action: "admin.repair_pro_topup",
        details: { admin, targetUserId: userId, applied: true, ...report },
      });
    }
    return { ...report, applied: apply, revision };
  });
  if (result?.applied) {
    await bumpPolicyVersion("pro.topup.repair");
    await bumpAclVersion("pro.topup.repair");
  }
  return result;
}

// При покупке на витрине Lava нет локального счёта и ref. В событии есть
// только product.id, поэтому принимаем лишь продукт с одним известным оффером.
async function isDirectProPayment(d: lava.WebhookFlat): Promise<boolean> {
  const e = env();
  const id = d.product?.id;
  if (!id || !e.LAVA_OFFER_ID_PRO_TOPUP || id === e.LAVA_PRODUCT_ID_PRO || id === e.LAVA_PRODUCT_ID_EXTRA_IP) return false;
  const offers = (await lava.getProducts()).items.find((p) => p.id === id)?.offers ?? [];
  const offer = offers.find((o) => o.id === e.LAVA_OFFER_ID_PRO_TOPUP);
  if (!offer) return false;
  const matchesPrice = offer.prices.some((p) =>
    p.periodicity === "ONE_TIME" && p.currency === d.currency && p.amount === d.amount);
  if (offers.length !== 1 || d.eventType !== "payment.success" || d.parentContractId ||
      d.status?.toLowerCase() !== "completed" || !d.amount || d.amount <= 0 || !matchesPrice) {
    throw new Error("Прямая покупка Pro требует сверки тарифа и суммы в Lava");
  }
  return true;
}

export class SaleReview extends Error {}

// У уровней подписки Lava общий product.id. Сверяем тариф и покупателя через API продавца.
async function verifiedProSale(id: string, expectedEmail: string) {
  const sale = await lava.getSale(id);
  const buyer = emailSchema.safeParse(sale.buyer?.email);
  const monthly = sale.type === "SUBSCRIPTION_FIRST_INVOICE";
  if (sale.id !== id || !buyer.success || buyer.data !== expectedEmail.trim().toLowerCase() ||
      sale.status.toUpperCase() !== "COMPLETED" || !sale.receipt || !sale.datetime || !Number.isFinite(Date.parse(sale.datetime)) ||
      (monthly ? sale.subscriptionStatus !== "ACTIVE" || (sale.parentInvoice && sale.parentInvoice.id !== id)
        : sale.type !== "INVOICE" || sale.parentInvoice || sale.subscriptionStatus)) {
    throw new SaleReview("Lava не подтвердила оплату Pro для этого email");
  }
  const e = env();
  const offerId = monthly ? e.LAVA_OFFER_ID_PRO : e.LAVA_OFFER_ID_PRO_TOPUP;
  const { items, nextPage } = await lava.getProducts();
  const matches = items.filter((p) => p.title === sale.product?.name);
  const product = matches[0];
  const offers = product?.offers?.filter((o) => o.name === sale.product?.offer) ?? [];
  const offer = offers[0];
  const { amount, currency } = sale.receipt;
  if (nextPage || matches.length !== 1 || !product?.title ||
      (monthly ? product.type !== "SUBSCRIPTION" || product.id !== e.LAVA_PRODUCT_ID_PRO : product.type !== "DIGITAL_PRODUCT") ||
      offers.length !== 1 || !offer?.name || !offerId || offer.id !== offerId || amount <= 0 ||
      !offer.prices.some((p) => p.periodicity === (monthly ? "MONTHLY" : "ONE_TIME") && p.currency === currency && p.amount === amount)) {
    throw new SaleReview("Не подтверждены продукт, тариф или сумма Pro");
  }
  const event: lava.WebhookFlat = {
    eventType: "payment.success", contractId: id, status: sale.status, timestamp: sale.datetime,
    buyer: { email: buyer.data }, product: { id: product.id, title: product.title }, amount, currency,
  };
  return { event, monthly, sale };
}

type DirectSale = Awaited<ReturnType<typeof verifiedProSale>>;

type MailSale = Pick<typeof schema.lavaMailEvents.$inferSelect, "id" | "attempts" | "invoiceId" | "email" | "amount" | "currency">;

/** У почтового канала нет права активировать регулярную подписку или оплачивать локальный заказ. */
export async function reconcileMailSale(mail: MailSale) {
  const { invoiceId, email, amount, currency } = mail;
  if (!invoiceId || !email || !amount || !currency) throw new SaleReview("Неполные данные продажи");
  const [known] = await db().select().from(schema.invoices).where(eq(schema.invoices.id, invoiceId)).limit(1);
  if (known) {
    if (["completed", "refunded", "duplicate"].includes(known.status)) return;
    throw new SaleReview("Уже есть локальный счёт. Проверьте его статус в биллинге");
  }
  const verified = await verifiedProSale(invoiceId, email);
  const d = verified.event;
  if (verified.monthly || d.amount !== Number(amount) || d.currency !== currency) {
    throw new SaleReview("Тип, сумма или валюта покупки не совпадают");
  }
  const age = Date.now() - eventTime(d).getTime();
  if (age < -300_000 || age > 7 * 86_400_000) throw new SaleReview("Дата продажи вне допустимого интервала");
  await applyFirstPayment(d, verified, mail);
  // Другой обработчик мог успеть провести платёж, пока выполнялся запрос к Lava.
  const [saved] = await db().select().from(schema.invoices).where(eq(schema.invoices.id, invoiceId)).limit(1);
  if (!saved || !["completed", "duplicate", "refunded"].includes(saved.status)) {
    throw new SaleReview("Проверьте состояние счёта в биллинге");
  }
}

/** Прямые продажи могут отсутствовать в списке счетов API. */
export async function reconcileDirectPro(id: string, email: string, admin: string, apply = false) {
  const [known] = await db().select().from(schema.invoices).where(eq(schema.invoices.id, id)).limit(1);
  if (known) throw new Error("Счёт уже зарегистрирован. Проверьте его в админке");
  const verified = await verifiedProSale(id, email);
  const d = verified.event;
  if (apply) {
    await applyFirstPayment(d, verified);
    const [saved] = await db().select().from(schema.invoices).where(eq(schema.invoices.id, id)).limit(1);
    if (saved?.status !== "completed" || !saved.subscriptionId) throw new Error("Проверьте зачисление в админке");
    await db().insert(schema.auditLog).values({
      action: "admin.reconcile_direct_pro", details: { admin, targetUserId: saved.userId, invoice: id, subscriptionId: saved.subscriptionId },
    });
  }
  return { id, buyer: d.buyer.email, amount: d.amount, currency: d.currency, paidAt: d.timestamp, product: d.product?.title, applied: apply };
}

/** Первая оплата (pro, extra_ip или разовое продление topup). */
export async function handleFirstPayment(d: lava.WebhookFlat): Promise<void> {
  return applyFirstPayment(d);
}

async function applyFirstPayment(d: lava.WebhookFlat, verified?: DirectSale, mail?: MailSale): Promise<void> {
  const e = env();
  const [invoice] = await db().select().from(schema.invoices).where(eq(schema.invoices.id, d.contractId)).limit(1);
  if (verified && invoice) return;
  if (invoice?.kind === "dedicated_family") return familyPayment(d);
  if (!invoice && !verified && e.LAVA_PRODUCT_ID_PRO && d.product?.id === e.LAVA_PRODUCT_ID_PRO) {
    verified = await verifiedProSale(d.contractId, d.buyer.email);
    if (!verified.monthly) throw new Error("Не совпадает тип платежа Lava");
    d = verified.event;
  }
  if (!invoice && !verified && e.LAVA_PRODUCT_ID_DEDICATED && d.product?.id === e.LAVA_PRODUCT_ID_DEDICATED) throw Error("Нет заказа Dedicated");
  const paidAt = eventTime(d);
  if (invoice?.status === "completed") {
    if (invoice.kind === "topup" || invoice.kind === "extra_ip_topup" || (await findSubscriptionByParent(d.contractId))) {
      // повтор уже обработанного события (lava.top ретраит, или пришло и по вебхуку, и по сверке)
      return;
    }
  }
  const directPro = verified ? !verified.monthly : !invoice && await isDirectProPayment(d);
  const isTopup = directPro || invoice?.kind === "topup";
  const isExtraIpTopup = invoice?.kind === "extra_ip_topup";
  const isExtraIp =
    invoice?.kind === "extra_ip" || (!invoice && !verified && Boolean(e.LAVA_PRODUCT_ID_EXTRA_IP && d.product?.id === e.LAVA_PRODUCT_ID_EXTRA_IP));

  if (!invoice && !directPro && !isExtraIp && (!e.LAVA_PRODUCT_ID_PRO || d.product?.id !== e.LAVA_PRODUCT_ID_PRO)) {
    await adminPayment(d, true, "Оплата другого продукта (пропущено)", null, null, `product.id=${d.product?.id ?? "?"}`);
    return;
  }

  const email = emailSchema.parse(invoice?.email ?? d.buyer.email);
  const user = invoice?.userId
    ? (await db().select().from(schema.users).where(eq(schema.users.id, invoice.userId)).limit(1))[0] ?? (await ensureUserByEmail(email))
    : await ensureUserByEmail(email);

  if (isTopup) {
    const result = await db().transaction(async (tx) => {
      const subs = await lockPro(tx, user.id);
      if (await alreadyProcessed(tx, d.contractId)) return;
      // После повторной покупки счёт может ещё ссылаться на старый контракт.
      const target = subs.find((s) => ["active", "past_due", "cancelled"].includes(s.status))
        ?? subs.find((s) => s.id === invoice?.subscriptionId && s.status === "expired" && s.periodEnd && s.periodEnd <= new Date());
      if (directPro && target?.provider === "manual") {
        throw new SaleReview("Уже выдан ручной доступ Pro. Сверьте прямую оплату перед продлением");
      }
      if (mail && subs.filter(s => s.status === "active" || s.status === "past_due").length > 1) {
        throw new SaleReview("Несколько действующих подписок Pro");
      }
      if (!target && !directPro) {
        await upsertInvoice(d, user.id, null, "topup", "completed", tx);
        return null;
      }
      const before = target?.status ?? null;
      const end = renewedPeriodEnd(target?.periodEnd ?? null, paidAt, "MONTHLY");
      const status = !before || before === "expired" ? "cancelled" : before === "past_due" ? "active" : before;
      let subscriptionId: string;
      if (target) {
        // Разовый платёж не меняет график списаний и не включает автопродление.
        subscriptionId = target.id;
        await tx.update(schema.subscriptions).set({
          status, periodEnd: end, providerPeriodEnd: target.providerPeriodEnd ?? target.periodEnd,
          lastEventAt: target.lastEventAt && target.lastEventAt > paidAt ? target.lastEventAt : paidAt,
          updatedAt: new Date(),
        }).where(eq(schema.subscriptions.id, target.id));
      } else {
        const [created] = await tx.insert(schema.subscriptions).values({
          userId: user.id, plan: "pro", parentContractId: null, offerId: e.LAVA_OFFER_ID_PRO_TOPUP,
          currency: d.currency, periodicity: "ONE_TIME", status,
          startedAt: paidAt, periodEnd: end, lastEventAt: paidAt,
        }).returning();
        subscriptionId = created!.id;
        await ensureAccessToken(user.id, tx);
      }
      await upsertInvoice(d, user.id, subscriptionId, "topup", "completed", tx);
      const until = accessUntil(status, end, e.GRACE_DAYS);
      const tpl = target ? renewedMail(until) : onboardingMail(await createLoginLink(user.email, 72 * 3600, "/account", tx), until);
      await enqueueMail({ to: user.email, subject: tpl.subject, text: tpl.text, html: tpl.html }, tx);
      await adminPayment(d, true, target ? "Разовое продление Pro (ONE_TIME)" : "Разовая покупка Pro",
        before, status, `Подписка ${subscriptionId} до ${end.toISOString()}`, tx);
      if (mail) {
        const events = schema.lavaMailEvents;
        const [done] = await tx.update(events).set({ status: "completed", processedAt: new Date(), error: null })
          .where(and(eq(events.id, mail.id), eq(events.status, "processing"), eq(events.attempts, mail.attempts)))
          .returning({ id: events.id });
        if (!done) throw new Error("Задание передано другому обработчику");
        await tx.insert(schema.auditLog).values({
          action: "billing.lava_mail", details: { event: mail.id, targetUserId: user.id, invoice: d.contractId, subscriptionId },
        });
      }
      // Версии доступны и после рестарта между COMMIT и NOTIFY.
      const policy = await incrementSetting(POLICY_VERSION_KEY, tx);
      const acl = await incrementSetting(ACL_VERSION_KEY, tx);
      return { policy, acl };
    });
    if (result === null) {
      await adminPayment(d, false, "Разовое продление Pro (ONE_TIME): подписка не найдена", null, null);
    } else if (result) {
      await notify(CHANNEL_POLICY, `${result.policy}:topup.success`);
      await notify(CHANNEL_ACL, `${result.acl}:topup.success`);
    }
    return;
  }

  if (isExtraIpTopup) {
    let targetSub = invoice?.subscriptionId
      ? (await db().select().from(schema.subscriptions).where(eq(schema.subscriptions.id, invoice.subscriptionId)).limit(1))[0] ?? null
      : null;
    if (!targetSub) {
      const extraSubs = await db()
        .select()
        .from(schema.subscriptions)
        .where(and(eq(schema.subscriptions.userId, user.id), eq(schema.subscriptions.plan, "extra_ip")));
      targetSub = extraSubs.sort((a, b) => SUB_RANK[b.status] - SUB_RANK[a.status] || b.updatedAt.getTime() - a.updatedAt.getTime())[0] ?? null;
    }
    if (!targetSub) {
      await upsertInvoice(d, user.id, null, "extra_ip_topup", "completed");
      await adminPayment(d, false, "Разовое продление доп. IP (ONE_TIME): подписка не найдена", null, null);
      return;
    }
    const before = targetSub.status;
    const newPeriodEnd = renewedPeriodEnd(targetSub.periodEnd, paidAt, "MONTHLY");
    const newStatus: SubscriptionStatus = targetSub.status === "past_due" ? "active" : targetSub.status;
    await db()
      .update(schema.subscriptions)
      .set({ status: newStatus, periodEnd: newPeriodEnd, lastEventAt: paidAt, updatedAt: new Date() })
      .where(eq(schema.subscriptions.id, targetSub.id));
    await upsertInvoice(d, user.id, targetSub.id, "extra_ip_topup", "completed");
    await bumpPolicyVersion("extra_ip_topup.success");
    await bumpAclVersion("extra_ip_topup.success");
    const tpl = renewedMail(accessUntil(newStatus, newPeriodEnd, e.GRACE_DAYS));
    await enqueueMail({ to: user.email, subject: tpl.subject, text: tpl.text, html: tpl.html });
    await adminPayment(d, true, "Разовое продление доп. IP (ONE_TIME)", before, newStatus, `Продлена подписка extra_ip ${targetSub.id} до ${newPeriodEnd.toISOString()}`);
    return;
  }

  if (isExtraIp) {
    let periodEnd = firstPeriodEnd(paidAt, "MONTHLY");
    try {
      const details = await lava.getInvoice(d.contractId);
      const exp = details.subscriptionDetails?.expiredAt ? new Date(details.subscriptionDetails.expiredAt) : null;
      if (exp && !Number.isNaN(exp.getTime()) && exp.getTime() > paidAt.getTime()) periodEnd = exp;
    } catch (err) {
      console.warn(`[billing] GET /api/v1/invoices/${d.contractId} не удался, используем +1 месяц: ${(err as Error)?.message}`);
    }
    let sub = await findSubscriptionByParent(d.contractId);
    if (!sub) {
      const [created] = await db()
        .insert(schema.subscriptions)
        .values({
          userId: user.id,
          plan: "extra_ip",
          parentContractId: d.contractId,
          offerId: e.LAVA_OFFER_ID_EXTRA_IP || null,
          currency: d.currency ?? invoice?.currency ?? null,
          periodicity: "MONTHLY",
          status: "active",
          startedAt: paidAt,
          periodEnd,
          lastEventAt: paidAt,
          updatedAt: new Date(),
        })
        .returning();
      sub = created!;
    } else {
      await db()
        .update(schema.subscriptions)
        .set({ status: "active", startedAt: sub.startedAt ?? paidAt, periodEnd, lastEventAt: paidAt, cancelledAt: null, updatedAt: new Date() })
        .where(eq(schema.subscriptions.id, sub.id));
      sub = { ...sub, status: "active", periodEnd };
    }
    await upsertInvoice(d, user.id, sub.id, "extra_ip", "completed");
    await ensureAccessToken(user.id);
    await bumpPolicyVersion("extra_ip.success");
    await bumpAclVersion("extra_ip.success");
    await adminPayment(d, true, "Новая подписка: доп. IP (extra_ip)", null, "active", `Добавлено +${e.EXTRA_IP_SLOTS} слотов IP.`);
    return;
  }

  let providerEnd = firstPeriodEnd(paidAt, "MONTHLY");
  let periodicity = "MONTHLY";
  try {
    const details = verified?.sale ?? await lava.getInvoice(d.contractId);
    const exp = details.subscriptionDetails?.expiredAt ? new Date(details.subscriptionDetails.expiredAt) : null;
    if (exp && !Number.isNaN(exp.getTime()) && exp.getTime() > paidAt.getTime()) providerEnd = exp;
  } catch (err) {
    console.warn(`[billing] GET /api/v1/invoices/${d.contractId} не удался, используем +1 месяц: ${(err as Error)?.message}`);
  }
  if (invoice?.raw && typeof invoice.raw === "object" && "periodicity" in (invoice.raw as Record<string, unknown>)) {
    periodicity = String((invoice.raw as Record<string, unknown>)["periodicity"] ?? "MONTHLY");
  }

  const result = await db().transaction(async (tx) => {
    const subs = await lockPro(tx, user.id);
    if (await alreadyProcessed(tx, d.contractId)) return;
    const existing = subs.find((s) => s.status === "active" || s.status === "past_due");
    if (existing && existing.parentContractId !== d.contractId) {
      if (verified) throw new Error("Уже есть доступ Pro. Сверьте прямую подписку в Lava");
      await upsertInvoice(d, user.id, null, "first", "duplicate", tx);
      return { duplicate: existing };
    }
    const same = subs.find((s) => s.parentContractId === d.contractId);
    if (same) {
      await upsertInvoice(d, user.id, same.id, "first", "completed", tx);
      return;
    }
    // Старый periodEnd уже включает все оплаченные topup. Переносим остаток один раз.
    const previous = subs.filter((s) => s.status === "cancelled" && s.periodEnd && s.periodEnd > paidAt);
    const carry = previous[0]?.periodEnd;
    const end = carry ? new Date(Math.max(providerEnd.getTime(), renewedPeriodEnd(carry, paidAt, periodicity).getTime())) : providerEnd;
    const [created] = await tx.insert(schema.subscriptions).values({
      userId: user.id, plan: "pro", parentContractId: d.contractId,
      offerId: e.LAVA_OFFER_ID_PRO || null, currency: d.currency ?? invoice?.currency ?? null,
      periodicity, status: "active", startedAt: paidAt, periodEnd: end,
      providerPeriodEnd: carry ? providerEnd : null, lastEventAt: paidAt, updatedAt: new Date(),
    }).returning();
    if (previous.length) {
      // Не отправлять напоминания и письмо об истечении по перенесённым периодам.
      await tx.update(schema.subscriptions).set({ status: "expired", updatedAt: new Date() })
        .where(inArray(schema.subscriptions.id, previous.map((s) => s.id)));
    }
    await upsertInvoice(d, user.id, created!.id, "first", "completed", tx);
    return { end };
  });
  if (!result) return;
  if (result.duplicate) {
    // двойная покупка: отменяем новый контракт, деньги возвращает админ вручную
    try {
      await lava.cancelSubscription(d.contractId, email);
    } catch (err) {
      console.warn(`[billing] не удалось отменить дублирующий контракт ${d.contractId}: ${(err as Error)?.message}`);
    }
    await adminPayment(d, true, "Двойная покупка — вернуть деньги вручную", result.duplicate.status, result.duplicate.status, `Новый контракт ${d.contractId} отменён автоматически.`);
    return;
  }

  const periodEnd = result.end;
  await ensureAccessToken(user.id);
  await bumpPolicyVersion("payment.success");
  await bumpAclVersion("payment.success");

  const until = accessUntil("active", periodEnd, e.GRACE_DAYS);
  const link = await createLoginLink(user.email, 72 * 3600);
  const tpl = onboardingMail(link, until);
  await enqueueMail({ to: user.email, subject: tpl.subject, text: tpl.text, html: tpl.html });
  await adminPayment(d, true, "Оплата Pro (первая)", null, "active");
}

export async function handleRenewalSuccess(d: lava.WebhookFlat): Promise<void> {
  const e = env();
  const paidAt = eventTime(d);
  const parent = d.parentContractId ?? d.contractId;
  const [seen] = await db().select({ status: schema.invoices.status, kind: schema.invoices.kind }).from(schema.invoices).where(eq(schema.invoices.id, d.contractId)).limit(1);
  if (seen?.kind === "topup" || seen?.kind === "extra_ip_topup") return handleFirstPayment(d);
  if (seen?.status === "completed" && d.contractId !== parent) {
    return; // это продление уже учтено
  }
  const sub = await findSubscriptionByParent(parent);
  if (!sub) {
    // продление неизвестной нам подписки — трактуем как первую оплату по родительскому контракту
    await handleFirstPayment({ ...d, contractId: parent, parentContractId: null });
    return;
  }
  if(sub.plan==="dedicated_family")return familyPayment(d,parent);
  const renewal = await db().transaction(async (tx) => {
    const [current] = await tx.select().from(schema.subscriptions).where(eq(schema.subscriptions.id, sub.id)).for("update");
    if (!current || (d.contractId !== parent && await alreadyProcessed(tx, d.contractId))) return;
    const { providerPeriodEnd, periodicity } = current;
    // Сверка могла уже увидеть новый период до доставки вебхука.
    const aligned = providerPeriodEnd && firstPeriodEnd(paidAt, periodicity).getTime() <= providerPeriodEnd.getTime() + 60_000;
    const end = aligned && current.periodEnd ? current.periodEnd : renewedPeriodEnd(current.periodEnd, paidAt, periodicity);
    const next = providerPeriodEnd && !aligned ? renewedPeriodEnd(providerPeriodEnd, paidAt, periodicity) : providerPeriodEnd;
    const before = current.status;
    await tx.update(schema.subscriptions)
      .set({ status: "active", periodEnd: end, providerPeriodEnd: next, lastEventAt: paidAt, updatedAt: new Date() })
      .where(eq(schema.subscriptions.id, sub.id));
    await upsertInvoice(d, sub.userId, sub.id, "renewal", "completed", tx);
    return { before, periodEnd: end };
  });
  if (!renewal) return;
  const { before, periodEnd } = renewal;
  await bumpPolicyVersion("renewal.success");
  await bumpAclVersion("renewal.success");
  const [user] = await db().select().from(schema.users).where(eq(schema.users.id, sub.userId)).limit(1);
  if (user && sub.plan === "pro") {
    const tpl = renewedMail(accessUntil("active", periodEnd, e.GRACE_DAYS));
    await enqueueMail({ to: user.email, subject: tpl.subject, text: tpl.text, html: tpl.html });
  }
  const planLabel = sub.plan==="dedicated_family"?"Перевал Dedicated":sub.plan === "extra_ip" ? "доп. IP / extra_ip" : "Pro";
  await adminPayment(d, true, `Продление (${planLabel})`, before, "active");
}

export async function handleRenewalFailed(d: lava.WebhookFlat): Promise<void> {
  const e = env();
  const parent = d.parentContractId ?? d.contractId;
  const sub = await findSubscriptionByParent(parent);
  if (!sub) {
    await adminPayment(d, false, "Неудачное продление неизвестной подписки", null, null);
    return;
  }
  const before = sub.status;
  if(sub.plan==="dedicated_family"){
    const [user]=await db().select().from(schema.users).where(eq(schema.users.id,sub.userId));
    if(user)await enqueueMail({to:user.email,subject:"Dedicated · продление не прошло",text:"Проверьте способ оплаты в lava.top. Доступ сохранится до конца оплаченного периода."});
    return;
  }
  if (sub.status === "active") {
    await db().update(schema.subscriptions).set({ status: "past_due", lastEventAt: eventTime(d), updatedAt: new Date() }).where(eq(schema.subscriptions.id, sub.id));
    await bumpPolicyVersion("renewal.failed");
  }
  await upsertInvoice(d, sub.userId, sub.id, "renewal", "failed");
  const [user] = await db().select().from(schema.users).where(eq(schema.users.id, sub.userId)).limit(1);
  if (user) {
    const tpl = pastDueMail(accessUntil("past_due", sub.periodEnd, e.GRACE_DAYS));
    await enqueueMail({ to: user.email, subject: tpl.subject, text: tpl.text, html: tpl.html });
  }
  await adminPayment(d, false, "Неудачное продление", before, "past_due");
}

export async function handlePaymentFailed(d: lava.WebhookFlat): Promise<void> {
  const [invoice] = await db().select().from(schema.invoices).where(eq(schema.invoices.id, d.contractId)).limit(1);
  if (invoice && !invoice.subscriptionId && invoice.status!=="completed") {
    await db().update(schema.invoices).set({ status: "failed", raw: invoice.kind==="dedicated_family"?invoice.raw:d as object, updatedAt: new Date() }).where(eq(schema.invoices.id, invoice.id));
  }
  await adminPayment(d, false, "Неудачная оплата", null, null);
}

export async function handleCancelled(d: lava.WebhookFlat): Promise<void> {
  const e = env();
  const parent = d.parentContractId ?? d.contractId;
  const sub = await findSubscriptionByParent(parent);
  if (!sub) {
    await adminPayment(d, true, "Отмена неизвестной подписки", null, null);
    return;
  }
  const before = sub.status;
  if (sub.status !== "cancelled" && sub.status !== "expired") {
    await db()
      .update(schema.subscriptions)
      .set({ status: "cancelled", cancelledAt: eventTime(d), lastEventAt: eventTime(d), updatedAt: new Date() })
      .where(eq(schema.subscriptions.id, sub.id));
    await bumpPolicyVersion("cancelled");
    const [user] = await db().select().from(schema.users).where(eq(schema.users.id, sub.userId)).limit(1);
    if (user && sub.plan === "pro") {
      const tpl = cancelledMail(accessUntil("cancelled", sub.periodEnd, e.GRACE_DAYS));
      await enqueueMail({ to: user.email, subject: tpl.subject, text: tpl.text, html: tpl.html });
    }
  }
  const planLabel = sub.plan==="dedicated_family"?"Перевал Dedicated":sub.plan === "extra_ip" ? "доп. IP / extra_ip" : "Pro";
  await adminPayment(d, true, `Отмена подписки (${planLabel})`, before, "cancelled", `plan=${sub.plan}`);
}

export async function handleRefundOrChargeback(ev: lava.WebhookEnvelope): Promise<void> {
  const data = ev.data;
  const email = String(data["customer_email"] ?? data["email"] ?? "").toLowerCase();
  const amount = String(data["amount"] ?? "?");
  const currency = String(data["currency"] ?? "");
  let affected: string | null = null;
  const contract=String(data["contract_id"]??data["invoice_id"]??"");
  const [match]=await db().select().from(schema.invoices).where(eq(schema.invoices.id,contract));
  const [target]=match?.subscriptionId?await db().select().from(schema.subscriptions).where(eq(schema.subscriptions.id,match.subscriptionId)):[];
  if(target?.plan==="dedicated_family"){
    await db().transaction(async tx=>{
      await tx.update(schema.invoices).set({status:"refunded"}).where(eq(schema.invoices.id,contract));
      await tx.update(schema.subscriptions).set({status:"expired",periodEnd:new Date()}).where(eq(schema.subscriptions.id,target.id));
    });
    affected=target.id;
  }else if (email && match?.kind!=="dedicated_family") {
    const [user] = await db().select().from(schema.users).where(eq(schema.users.email, email)).limit(1);
    if (user) {
      if(!target&&(await db().select().from(schema.subscriptions).where(and(eq(schema.subscriptions.userId,user.id),eq(schema.subscriptions.plan,"dedicated_family")))).length){
        await enqueueAdminMail("Нужна сверка возврата",ev.event_id);
        return;
      }
      const subs = await db()
        .select()
        .from(schema.subscriptions)
        .where(and(eq(schema.subscriptions.userId, user.id), inArray(schema.subscriptions.plan, ["pro", "extra_ip"]), inArray(schema.subscriptions.status, ["active", "past_due", "cancelled"])));
      for (const s of subs) {
        await db().update(schema.subscriptions).set({ status: "expired", lastEventAt: new Date(), updatedAt: new Date() }).where(eq(schema.subscriptions.id, s.id));
        affected = s.id;
      }
      if (subs.length) {
        await bumpPolicyVersion(ev.event_type);
        await bumpAclVersion(ev.event_type);
      }
    }
  }
  const t = adminPaymentMail({
    ok: false,
    title: ev.event_type === "refund.success" ? "Возврат средств" : "Чарджбэк",
    email: email || "?",
    amount,
    currency,
    eventType: ev.event_type,
    contractId: String(data["refund_id"] ?? data["chargeback_id"] ?? ev.event_id),
    statusBefore: affected ? "active" : null,
    statusAfter: affected ? "expired" : null,
    note: affected ? "Доступ отключён." : "Подписка в базе не найдена.",
  });
  await enqueueAdminMail(t.subject, t.text, t.html, email || undefined);
}

async function upsertInvoice(d: lava.WebhookFlat, userId: string, subscriptionId: string | null, kind: InvoiceKind, status: string, store: Pick<ReturnType<typeof db>, "insert"> = db()) {
  await store
    .insert(schema.invoices)
    .values({
      id: d.contractId,
      ref: crypto.randomUUID(),
      email: d.buyer.email.trim().toLowerCase(),
      userId,
      subscriptionId,
      kind,
      status,
      amount: d.amount != null ? String(d.amount) : null,
      currency: d.currency ?? null,
      raw: d as object,
    })
    .onConflictDoUpdate({
      target: schema.invoices.id,
      set: { status, subscriptionId, userId, raw: d as object, updatedAt: new Date() },
    });
}

export async function ensureAccessToken(userId: string, store: Pick<ReturnType<typeof db>, "select" | "insert"> = db()): Promise<string> {
  const [existing] = await store
    .select()
    .from(schema.accessTokens)
    .where(and(eq(schema.accessTokens.userId, userId), eq(schema.accessTokens.revokedAt, null as unknown as Date)))
    .limit(1);
  if (existing) return existing.token;
  const live = await store.select().from(schema.accessTokens).where(eq(schema.accessTokens.userId, userId));
  const active = live.find((t) => !t.revokedAt);
  if (active) return active.token;
  for (let i = 0; i < 5; i++) {
    const token = generateAccessToken();
    const rows = await store.insert(schema.accessTokens).values({ userId, token }).onConflictDoNothing().returning({ token: schema.accessTokens.token });
    if (rows[0]) return rows[0].token;
  }
  throw new Error("не удалось выпустить уникальный токен");
}

// ---------------------------------------------------------------- статус инвойса / on-demand сверка

const onDemandChecks = new Map<string, number>();

export async function invoiceStatusByRef(ref: string): Promise<{ status: string; paid: boolean; dedicated:boolean; proTopup: boolean; invoiceId: string | null }> {
  const [inv] = await db().select().from(schema.invoices).where(eq(schema.invoices.ref, ref)).limit(1);
  if (!inv) throw new HttpError(404, "Инвойс не найден.", "not_found");
  let status = inv.status;
  const paidStatuses = new Set(["completed", "subscription-active"]);
  if (!paidStatuses.has(status) && status !== "failed" && status!=="refunded" && Date.now() - inv.createdAt.getTime() > 10_000) {
    const last = onDemandChecks.get(inv.id) ?? 0;
    if (Date.now() - last > 10_000) {
      onDemandChecks.set(inv.id, Date.now());
      try {
        const details = await lava.getInvoice(inv.id);
        const remoteStatus = details.status.toLowerCase().replaceAll("_", "-");
        if (paidStatuses.has(remoteStatus) || details.subscriptionStatus === "ACTIVE") {
          // вебхук ещё не дошёл — обрабатываем как payment.success (идемпотентно)
          await handleFirstPayment({
            eventType: "payment.success",
            contractId: inv.id,
            parentContractId: details.parentInvoice?.id ?? null,
            buyer: { email: details.buyer?.email ?? inv.email },
            amount: details.receipt?.amount,
            currency: details.receipt?.currency ?? inv.currency ?? undefined,
            status: details.status,
            timestamp: details.datetime ?? new Date().toISOString(),
            product: {
              id: (inv.kind==="dedicated_family"?env().LAVA_PRODUCT_ID_DEDICATED:inv.kind === "extra_ip" ? env().LAVA_PRODUCT_ID_EXTRA_IP : env().LAVA_PRODUCT_ID_PRO) || undefined,
              title: details.product?.name,
            },
          });
        } else if (remoteStatus === "failed" || remoteStatus === "cancelled") {
          await db().update(schema.invoices).set({ status: remoteStatus, updatedAt: new Date() })
            .where(and(eq(schema.invoices.id, inv.id), eq(schema.invoices.status, inv.status)));
        }
        // Пока ждали Lava, вебхук мог уже записать итоговый статус.
        const [saved] = await db().select({ status: schema.invoices.status }).from(schema.invoices).where(eq(schema.invoices.id, inv.id)).limit(1);
        status = saved?.status ?? status;
      } catch (err) {
        console.warn(`[billing] on-demand проверка ${inv.id}: ${(err as Error)?.message ?? err}`);
      }
    }
  }
  return { status, dedicated:inv.kind==="dedicated_family", proTopup: inv.kind === "topup", paid: paidStatuses.has(status), invoiceId: inv.id };
}

// ---------------------------------------------------------------- действия пользователя

export async function cancelUserSubscription(userId: string, email: string, subscriptionId?: string): Promise<void> {
  const subs = await db()
    .select()
    .from(schema.subscriptions)
    .where(
      subscriptionId
        ? and(eq(schema.subscriptions.id, subscriptionId), eq(schema.subscriptions.userId, userId), inArray(schema.subscriptions.status, ["active", "past_due"]))
        : and(eq(schema.subscriptions.userId, userId), eq(schema.subscriptions.plan,"pro"), inArray(schema.subscriptions.status, ["active", "past_due"])),
    );
  const sub = subs.sort((a, b) => (a.plan === "pro" ? -1 : 1) - (b.plan === "pro" ? -1 : 1))[0];
  if (!sub || !sub.parentContractId) throw new HttpError(409, "Активной подписки нет.", "no_subscription");
  await lava.cancelSubscription(sub.parentContractId, email);
  await db()
    .update(schema.subscriptions)
    .set({ status: "cancelled", cancelledAt: new Date(), updatedAt: new Date() })
    .where(eq(schema.subscriptions.id, sub.id));
  await bumpPolicyVersion("user.cancel");
  await bumpAclVersion("user.cancel");
  if (sub.plan === "pro") {
    const tpl = cancelledMail(accessUntil("cancelled", sub.periodEnd, env().GRACE_DAYS));
    await enqueueMail({ to: email, subject: tpl.subject, text: tpl.text, html: tpl.html });
  }
  const planLabel = sub.plan==="dedicated_family"?"Перевал Dedicated":sub.plan === "extra_ip" ? "доп. IP / extra_ip" : "Pro";
  const t = adminPaymentMail({
    ok: true,
    title: `Отмена из кабинета (${planLabel})`,
    email,
    amount: "-",
    currency: sub.currency ?? "",
    eventType: "user.cancel",
    contractId: sub.parentContractId,
    statusBefore: sub.status,
    statusAfter: "cancelled",
    note: `plan=${sub.plan}`,
  });
  await enqueueAdminMail(t.subject, t.text, t.html, email);
}

// ---------------------------------------------------------------- планировщик

export async function reconcileSubscriptions(now: Date = new Date()): Promise<{ expired: number; aligned: number; reminded: number }> {
  const e = env();
  let expired = 0;
  let aligned = 0;
  let reminded = 0;
  let changed = false;
  const soon = new Date(now.getTime() + 2 * 86_400_000);
  const candidates = await db()
    .select()
    .from(schema.subscriptions)
    .where(and(inArray(schema.subscriptions.status, ["active", "past_due", "cancelled"]), or(
      lt(schema.subscriptions.periodEnd, soon),
      and(inArray(schema.subscriptions.status, ["active", "past_due"]), lt(schema.subscriptions.providerPeriodEnd, soon)),
    )));
  for (const sub of candidates) {
    if(sub.plan==="dedicated_family")continue;
    let status: SubscriptionStatus = sub.status;
    let periodEnd = sub.periodEnd;
    let providerPeriodEnd = sub.providerPeriodEnd;
    if (sub.parentContractId && (status === "active" || status === "past_due")) {
      try {
        const details = await lava.getInvoice(sub.parentContractId);
        const exp = details.subscriptionDetails?.expiredAt ? new Date(details.subscriptionDetails.expiredAt) : null;
        if (exp && !Number.isNaN(exp.getTime())) {
          if (providerPeriodEnd && periodEnd) {
            // Отдельный срок доступа: lava.top знает только о регулярных списаниях.
            // Не отнимаем предоплату при запаздывании данных или отмене.
            if (exp.getTime() > providerPeriodEnd.getTime() + 60_000) {
              periodEnd = advancePrepaidEnd(periodEnd, providerPeriodEnd, exp, sub.periodicity);
              providerPeriodEnd = exp;
            }
          } else if (!periodEnd || Math.abs(exp.getTime() - periodEnd.getTime()) > 60_000) {
            periodEnd = exp;
          }
        }
        if (details.subscriptionStatus === "CANCELLED") status = "cancelled";
        else if (details.subscriptionStatus === "ACTIVE" && status === "past_due") status = "active";
      } catch (err) {
        console.warn(`[reconcile] ${sub.parentContractId}: ${(err as Error)?.message ?? err}`);
      }
    }
    if (shouldExpire(status, periodEnd, e.GRACE_DAYS, now)) status = "expired";
    const moved = periodEnd?.getTime() !== sub.periodEnd?.getTime() || providerPeriodEnd?.getTime() !== sub.providerPeriodEnd?.getTime();
    if (status === sub.status && !moved) continue;
    // Пока запрашивали lava.top, вебхук мог изменить срок или перенести его на новый контракт.
    const [saved] = await db().update(schema.subscriptions).set({ status, periodEnd, providerPeriodEnd, updatedAt: now })
      .where(and(eq(schema.subscriptions.id, sub.id), eq(schema.subscriptions.status, sub.status),
        sub.periodEnd ? eq(schema.subscriptions.periodEnd, sub.periodEnd) : undefined))
      .returning({ id: schema.subscriptions.id });
    if (!saved) continue;
    changed = true;
    if (moved) aligned++;
    if (status === "expired") {
      expired++;
      const [user] = await db().select().from(schema.users).where(eq(schema.users.id, sub.userId)).limit(1);
      if (user) {
        const tpl = expiredMail();
        await enqueueMail({ to: user.email, subject: tpl.subject, text: tpl.text, html: tpl.html });
      }
    }
  }
  if (changed) {
    await bumpPolicyVersion("reconcile");
    await bumpAclVersion("reconcile");
  }
  // напоминание за 3 дня отменённым
  const remindFrom = new Date(now.getTime() + 2 * 86_400_000);
  const remindTo = new Date(now.getTime() + 3 * 86_400_000);
  const cancelled = await db()
    .select()
    .from(schema.subscriptions)
    .where(and(eq(schema.subscriptions.status, "cancelled"), gt(schema.subscriptions.periodEnd, remindFrom), lt(schema.subscriptions.periodEnd, remindTo)));
  for (const sub of cancelled) {
    if(sub.plan==="dedicated_family")continue;
    const key = `reminded:${sub.id}`;
    if (await getSetting(key)) continue;
    const [user] = await db().select().from(schema.users).where(eq(schema.users.id, sub.userId)).limit(1);
    if (user && sub.periodEnd) {
      const tpl = expiringSoonMail(sub.periodEnd);
      await enqueueMail({ to: user.email, subject: tpl.subject, text: tpl.text, html: tpl.html });
      await setSetting(key, now.toISOString());
      reminded++;
    }
  }
  return { expired, aligned, reminded };
}
