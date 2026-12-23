import { and, asc, eq, inArray, lte, sql } from "drizzle-orm";
import { ImapFlow } from "imapflow";
import { simpleParser } from "mailparser";
import { reconcileMailSale, SaleReview } from "@/lib/billing";
import { sha256Hex } from "@/lib/crypto";
import { db, schema } from "@/lib/db/client";
import { emailSchema } from "@/lib/http";
import { LavaError } from "@/lib/lava";
import { enqueueAdminMail } from "@/lib/mail";
import { getSetting, setSetting } from "@/lib/settings";

const events = schema.lavaMailEvents;
const MAX_BYTES = 1024 * 1024;
const MINUTE = 60_000;
const RETRIES = [1, 5, 15, 30, 60];
const sender = "noreply@lavatop.app";
const subject = "Успешная продажа цифрового продукта";
const inbox = "lava@pereval.top";
const adminUrl = "https://pereval.top/admin/billing/lava-mail";

export function parseSaleNotice(html: string) {
  // Ни по одной ссылке из письма не переходим. UUID используется только в API продавца.
  const ids = new Set(Array.from(html.matchAll(/\bhref\s*=\s*["']https:\/\/app\.lava\.top\/my-sales\?record=([0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12})["']/gi),
    m => m[1]!.toLowerCase()));
  const text = html.replace(/<[^<>]*>/g, " ").replace(/&nbsp;|&#160;/gi, " ").replace(/\s+/g, " ");
  const buyers = [...text.matchAll(/Покупатель:\s*([^\s]+)/gi)];
  const prices = [...text.matchAll(/Стоимость:\s*([A-Z]{3})\s+([0-9]+(?:[.,][0-9]{1,2})?)(?=\s|$)/g)];
  const buyer = emailSchema.safeParse(buyers[0]?.[1]);
  if (ids.size !== 1 || buyers.length !== 1 || prices.length !== 1 || !buyer.success) {
    throw new SaleReview("Не удалось однозначно определить продажу, покупателя и сумму");
  }
  return { invoiceId: [...ids][0]!, email: buyer.data, currency: prices[0]![1]!, amount: prices[0]![2]!.replace(",", ".") };
}

export async function parseNotice(source: Buffer) {
  if (source.length > MAX_BYTES) throw new SaleReview("Размер письма превышает 1 МБ");
  const mail = await simpleParser(source, { skipHtmlToText: true, skipTextToHtml: true, skipImageLinks: true });
  if (mail.from?.value.length !== 1 || mail.from.value[0]?.address?.toLowerCase() !== sender ||
      !mail.subject?.startsWith(subject) || !mail.html) {
    throw new SaleReview("Неизвестный отправитель или формат уведомления");
  }
  return parseSaleNotice(mail.html);
}

async function readInbox(password: string) {
  const client = new ImapFlow({
    host: "mail.pereval.top", port: 993, secure: true, auth: { user: inbox, pass: password },
    logger: false, disableAutoIdle: true, connectionTimeout: 10_000, greetingTimeout: 10_000, socketTimeout: 20_000,
  });
  client.on("error", () => client.close());
  try {
    await client.connect();
    const folders = await client.list();
    for (const folder of ["Processed", "Review"]) {
      if (!folders.some(f => f.path === folder)) await client.mailboxCreate(folder);
    }
    const box = await client.mailboxOpen("INBOX");
    if (!box.exists) return;
    const messages = await client.fetchAll("1:" + Math.min(50, box.exists), { envelope: true, size: true, uid: true });
    for (const msg of messages) {
      const uid = String(msg.uid);
      const headers = msg.envelope;
      // Подтверждения пересылки и посторонняя почта не запускают запросов в Lava.
      if (headers?.from?.[0]?.address?.toLowerCase() !== sender) {
        await client.messageMove(uid, "Review", { uid: true });
        continue;
      }
      const messageId = sha256Hex(headers.messageId || `${box.uidValidity}:${uid}`);
      const [known] = await db().select({ status: events.status }).from(events).where(eq(events.messageId, messageId));
      if (known) {
        if (["review", "completed", "duplicate"].includes(known.status)) {
          await client.messageMove(uid, known.status === "review" ? "Review" : "Processed", { uid: true });
        }
        continue;
      }
      let notice;
      let error: string | undefined;
      if (!msg.size || msg.size > MAX_BYTES) error = "Недопустимый размер письма";
      else {
        const body = await client.fetchOne(uid, { source: { maxLength: MAX_BYTES } }, { uid: true });
        if (!body || !body.source || body.source.length !== msg.size) continue;
        try {
          notice = await parseNotice(body.source);
        } catch (err) {
          error = err instanceof SaleReview ? err.message : "Ошибка разбора MIME";
        }
      }
      // Сначала сохраняем событие. Переносим письмо только после фиксации конечного статуса.
      await db().insert(events).values({ messageId, ...notice, error }).onConflictDoNothing();
    }
  } finally {
    client.close();
  }
}

export function retryPlan(attempt: number, err: unknown, now: Date) {
  const delay = RETRIES[attempt - 1];
  const permanent = err instanceof SaleReview;
  const error = permanent ? err.message : err instanceof LavaError ? `Lava HTTP ${err.status}` : "Ошибка сверки продажи";
  return { error, retryAt: !permanent && delay ? new Date(now.getTime() + delay * MINUTE) : null };
}

export async function processNextSale(now = new Date()) {
  // nextAttemptAt служит также сроком аренды. После падения jobs задачу подхватит новый процесс.
  const row = await db().transaction(async tx => {
    const [next] = await tx.select().from(events).where(and(
      inArray(events.status, ["pending", "processing", "retry"]), lte(events.nextAttemptAt, now),
    )).orderBy(asc(events.nextAttemptAt)).limit(1).for("update", { skipLocked: true });
    if (!next) return;
    const [claimed] = await tx.update(events).set({
      status: "processing", attempts: sql`${events.attempts} + 1`, nextAttemptAt: new Date(now.getTime() + 3 * MINUTE),
    }).where(eq(events.id, next.id)).returning();
    return claimed;
  });
  if (!row) return false;
  const owned = and(eq(events.id, row.id), eq(events.status, "processing"), eq(events.attempts, row.attempts));
  try {
    if (!row.invoiceId) throw new SaleReview(row.error || "Письмо не распознано");
    await reconcileMailSale(row);
    // При зачислении статус уже сменился внутри транзакции биллинга.
    await db().update(events).set({ status: "duplicate", processedAt: new Date(), error: null }).where(owned);
  } catch (err) {
    const { error, retryAt } = retryPlan(row.attempts, err, new Date());
    await db().transaction(async tx => {
      const [updated] = await tx.update(events).set({
        status: retryAt ? "retry" : "review", error, nextAttemptAt: retryAt ?? now, processedAt: retryAt ? null : new Date(),
      }).where(owned).returning({ id: events.id });
      if (updated && !retryAt) {
        await enqueueAdminMail("Перевал Pro — проверьте продажу Lava",
          `${error}\nСобытие ${row.id}\n${adminUrl}`, undefined, undefined, tx);
      }
    });
  }
  return true;
}

type Health = { lastOk?: string; failedSince?: string; alerted?: boolean };
export async function runLavaMail() {
  if (process.env.LAVA_MAIL_MODE !== "apply") return;
  const started = Date.now();
  try {
    const password = process.env.MAIL_LAVA_PASSWORD;
    if (!password) throw new Error("IMAP не настроен");
    await readInbox(password);
    await setSetting("lava_mail_health", { lastOk: new Date().toISOString() });
  } catch {
    console.warn("[lava-mail] Ошибка чтения входящей почты");
    const health = await getSetting<Health>("lava_mail_health") ?? {};
    health.failedSince ??= new Date().toISOString();
    if (!health.alerted && Date.now() - Date.parse(health.failedSince) >= 10 * MINUTE) {
      await enqueueAdminMail("Перевал — недоступен ящик Lava", `Проверка IMAP завершается ошибкой более 10 минут.\n${adminUrl}`);
      health.alerted = true;
    }
    await setSetting("lava_mail_health", health);
  }
  // Сохранённые продажи обрабатываем и во время сбоя IMAP.
  for (let i = 0; i < 20 && Date.now() - started < 55_000; i++) {
    if (!await processNextSale()) break;
  }
}
