import { attachExternal, familyAction, manageOperation, queueDedicatedCheck, replaceDedicated } from "./family-admin";
import { connection } from "./dedicated-account";
import { dedicatedMobileconfig } from "./mobileconfig";
import { manualDedicated } from "./dedicated-access";
import { checkDomain, publishList } from "./domain-registry";
import { z } from "zod";
import * as admin from "@/lib/admin";
import { repairProTopup } from "@/lib/billing";
import { fmtDate } from "@/lib/mail-templates";

/**
 * Мутации админ-панели: одна точка входа POST /api/admin/action с discriminated union,
 * чтобы проверка Origin, прав и запись в audit_log были в одном месте.
 */

const id = z.string().min(1).max(64);

export const adminActionSchema = z.discriminatedUnion("action", [
  z.object({ action: z.literal("blocklist.check"), domain: z.string().max(1024) }),
  z.object({ action: z.literal("blocklist.publish"), id, confirmLarge: z.boolean() }),
  z.object({ action: z.literal("dedicated.profile"), userId: id, profileId: id }),
  z.object({ action: z.literal("dedicated.external"), id, current: id.nullable(), ip: z.ipv4() }),
  z.object({ action: z.literal("dedicated.replace"), id, current: id, location: id }),
  z.object({ action: z.literal("dedicated.check"), id, current: id }),
  z.object({ action: z.literal("dedicated.operation"), id, job: id, revision: id, command: z.enum(["retry", "delete"]) }),
  z.object({ action: z.literal("dedicated.manage"), id, command: z.enum(["resync", "reboot", "sync_dns", "issue_cert"]) }),
  z.object({ action: z.literal("dedicated.grant"), userId:id, days:z.number().int().min(1).max(3660), location:z.string().max(64), provision:z.boolean() }),
  z.object({ action: z.literal("dedicated.revoke"), userId:id }),
  z.object({ action: z.literal("user.grant"), userId: id, days: z.coerce.number().int().min(1).max(3660) }),
  z.object({ action: z.literal("user.topup_preview"), userId: id }),
  z.object({ action: z.literal("user.topup_apply"), userId: id, revision: z.string().regex(/^[a-f0-9]{64}$/) }),
  z.object({ action: z.literal("user.revoke"), userId: id }),
  z.object({ action: z.literal("user.login_link"), userId: id }),
  z.object({ action: z.literal("user.rotate_token"), userId: id }),
  z.object({ action: z.literal("user.remove_ip"), userId: id, ipId: id }),
  z.object({ action: z.literal("lava_mail.retry"), id }),
  z.object({ action: z.literal("webhook.replay"), id }),
  z.object({ action: z.literal("billing.reconcile") }),
  z.object({ action: z.literal("billing.refresh_plans") }),
  z.object({ action: z.literal("node.add"), name: z.string().trim().min(1).max(40), kind: z.string().max(20), ip: z.string().trim().max(45).optional() }),
  z.object({ action: z.literal("node.enabled"), id, enabled: z.boolean() }),
  z.object({ action: z.literal("node.delete"), id }),
  z.object({ action: z.literal("nodes.push"), what: z.enum(["policy", "acl"]) }),
  z.object({ action: z.literal("blockwatch.check") }),
  z.object({ action: z.literal("settings.node_max_clients"), maxClients: z.coerce.number().int().min(1).max(100_000) }),
  z.object({ action: z.literal("mail.retry"), id }),
  z.object({ action: z.literal("mail.delete"), id }),
  z.object({ action: z.literal("mail.test") }),
]);

export type AdminAction = z.infer<typeof adminActionSchema>;

/** Ответ действия: сообщение и, при необходимости, значение «показывается один раз» (секрет, ссылка, токен). */
export type AdminActionResult = {
  message: string;
  reveal?: { label: string; value: string };
  profile?: { doh: string; dot: string; mobileconfig: string };
  topup?: { revision: string; topups: string[]; invoice: string; currentEnd: string; paidUntil: string; correctedEnd: string };
};

export async function runAdminAction(who: admin.Admin, input: AdminAction): Promise<AdminActionResult> {
  switch (input.action) {
    case "blocklist.check": {
      const result = await checkDomain(input.domain);
      const matches = result.matches.map(m => m.source + " (" + m.domain + ")").join(", ");
      return { message: result.name + " — " + (matches || "совпадений нет") + (result.ready ? "" : ". Загружены не все списки.") };
    }
    case "blocklist.publish":
      await publishList(who, input.id, input.confirmLarge);
      return { message: "Ограничения опубликованы." };
    case "dedicated.profile": {
      const profile = await connection(input.userId, input.profileId);
      await admin.audit(who, "dedicated.profile", { targetUserId: input.userId, profileId: input.profileId });
      return {
        message: "Настройки профиля получены.",
        profile: { doh: profile.doh, dot: profile.dot, mobileconfig: dedicatedMobileconfig(input.profileId, profile) },
      };
    }
    case "dedicated.external":
      await attachExternal(who, input.id, input.current, input.ip);
      return { message: "Настройка внешнего VPS поставлена в очередь." };
    case "dedicated.replace":
      await replaceDedicated(who, input.id, input.current, input.location);
      return { message: "Замена поставлена в очередь. До переключения клиент продолжит пользоваться текущим VPS." };
    case "dedicated.check":
      await queueDedicatedCheck(who, input.id, input.current);
      return { message: "Проверка DNS и прокси из 9 точек РФ поставлена в очередь." };
    case "dedicated.operation":
      await manageOperation(who, input.id, input.command, input);
      return { message: input.command === "delete" ? "Задача удалена из очереди." : "Задача возвращена в очередь." };
    case "dedicated.manage": await familyAction(who,input.id,input.command); return {message:"Задача принята."};
    case "dedicated.grant": {
      const end=await manualDedicated(who,input.userId,input.days,input.location,input.provision);
      return {message:"Dedicated активен до "+fmtDate(end)};
    }
    case "dedicated.revoke":
      await manualDedicated(who,input.userId,null);
      return {message:"Ручной доступ Dedicated отключён."};
    case "user.grant": {
      const r = await admin.grantAccess(who, input.userId, input.days);
      return { message: `Доступ для ${r.email} активен до ${fmtDate(r.periodEnd)}.`, reveal: { label: "Персональный токен", value: r.token } };
    }
    case "user.topup_preview":
    case "user.topup_apply": {
      const report = input.action === "user.topup_apply"
        ? await repairProTopup(input.userId, who.email, true, { revision: input.revision, adminId: who.id })
        : await repairProTopup(input.userId, who.email);
      if (!report) return { message: "Подходящего переноса Pro не найдено. Изменений нет." };
      if (report.applied) return { message: `Остаток перенесён. График списаний сохранён. Доступ Pro до ${fmtDate(report.correctedEnd)}` };
      return {
        message: "Найден оплаченный остаток Pro.",
        topup: {
          revision: report.revision, topups: report.topups, invoice: report.invoice,
          currentEnd: fmtDate(report.providerPeriodEnd), paidUntil: fmtDate(report.paidUntil), correctedEnd: fmtDate(report.correctedEnd),
        },
      };
    }
    case "user.revoke": {
      const r = await admin.revokeAccess(who, input.userId);
      return { message: `Доступ для ${r.email} отключён (подписки переведены в expired).` };
    }
    case "user.login_link": {
      const r = await admin.issueLoginLink(who, input.userId);
      return { message: `Письмо со ссылкой для ${r.email} поставлено в очередь. Ссылка действует 24 ч.`, reveal: { label: "Ссылка входа", value: r.url } };
    }
    case "user.rotate_token": {
      const r = await admin.adminRotateToken(who, input.userId);
      return { message: "Токен перевыпущен; старый работает ещё 48 ч.", reveal: { label: "Новый токен", value: r.token } };
    }
    case "user.remove_ip":
      await admin.adminRemoveBoundIp(who, input.userId, input.ipId);
      return { message: "Привязка IP удалена." };
    case "lava_mail.retry":
      await admin.retryLavaMail(who, input.id);
      return { message: "Повторная сверка поставлена в очередь." };
    case "webhook.replay": {
      const r = await admin.replayWebhookEvent(who, input.id);
      return { message: `Событие ${r.type} обработано заново.` };
    }
    case "billing.reconcile": {
      const r = await admin.adminReconcile(who);
      return { message: `Сверка выполнена: истекло ${r.expired}, выровнено по lava.top ${r.aligned}, напоминаний ${r.reminded}.` };
    }
    case "billing.refresh_plans": {
      const r = await admin.adminRefreshPlans(who);
      const prices = Object.entries(r.pro).map(([c, a]) => `${a} ${c}`);
      return { message: prices.length ? `Цены обновлены: ${prices.join(", ")}.` : "lava.top не вернул цены; оставлен кеш." };
    }
    case "node.add": {
      const r = await admin.addNode(who, input.name, input.kind, input.ip ?? null);
      return {
        message: `Нода ${input.name} зарегистрирована. Секрет показывается один раз — запишите его в /etc/pereval/node.env как NODE_SECRET (или в GitHub Secrets для deploy.sh).`,
        reveal: { label: "NODE_SECRET", value: r.secret },
      };
    }
    case "node.enabled": {
      const r = await admin.setNodeEnabled(who, input.id, input.enabled);
      return { message: `Нода ${r.name} ${input.enabled ? "включена" : "отключена"}.` };
    }
    case "node.delete": {
      const r = await admin.deleteNode(who, input.id);
      return { message: `Нода ${r.name} удалена.` };
    }
    case "nodes.push": {
      const v = await admin.pushToNodes(who, input.what);
      return { message: `Версия ${input.what} поднята до ${v}; ноды получат снапшот в течение секунды.` };
    }
    case "blockwatch.check": {
      const r = await admin.runBlockWatchCheck(who);
      const issues = r.blocked + r.degraded + r.skewed + r.down;
      return {
        message: `Проверено серверов — ${r.checked}. Сбои — ${issues}, без данных — ${r.unknown}. Возможных блокировок — ${r.blocked}.`,
      };
    }
    case "settings.node_max_clients": {
      const r = await admin.setNodeMaxClients(who, input.maxClients);
      return { message: `Порог клиентов по умолчанию установлен: ${r.maxClients}.` };
    }
    case "mail.retry":
      await admin.retryMail(who, input.id);
      return { message: "Письмо вернётся в очередь и уйдёт в течение 15 с." };
    case "mail.delete":
      await admin.deleteMail(who, input.id);
      return { message: "Письмо удалено из очереди." };
    case "mail.test": {
      const r = await admin.sendTestMail(who);
      return { message: `Тестовое письмо на ${r.to} поставлено в очередь.` };
    }
  }
}
