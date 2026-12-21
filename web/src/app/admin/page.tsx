import { nodeInventory } from "@/jobs/node-targets";
import { mirrorStatuses, roleLabel } from "./infra/mirror-status";
import {familyOverview} from "@/lib/family-admin";
import type { Metadata } from "next";
import Link from "next/link";
import { requireAdminPage } from "@/lib/admin-auth";
import { adminOverview } from "@/lib/admin";
import { Card, Stat, Table, fmtDt, fmtN, ago, JsonDetails } from "@/components/admin/ui";
import { Badge } from "@/components/Section";

export const metadata: Metadata = { title: "Обзор" };
export const dynamic = "force-dynamic";

export default async function AdminOverviewPage() {
  await requireAdminPage();
  const now = new Date();
  const o = await adminOverview(now);
  const inventory = nodeInventory(o.nodes);
  const routes = mirrorStatuses(inventory, now, o.nodewatch, o.blockwatch);
  const nodeTargets = new Map(inventory.flatMap(row => row.registrations.map(n => [n.id, row.target] as const)));
  const staleNodes = o.nodes.filter((n) => n.stale);
  const overloadedNodes = (o.nodewatch?.nodes ?? []).filter((n) => n.overloaded);
  const blockedNodes = (o.blockwatch?.nodes ?? []).filter((n) => n.status === "blocked" || n.status === "degraded" || n.status === "skewed" || n.status === "down");
  const failedSupercell = (o.supercellwatch?.upstreams ?? []).filter((u) => !u.ok);
  const supercellCollisions = o.supercellwatch?.collisions ?? [];
  const problems: { text: string; href: string }[] = [];
  for (const { target: t } of inventory) {
    const route = t.kind === "mirror" && routes.get(t.ip);
    if (route && !route.ok) problems.push({
      text: t.name + " → " + t.peer?.name + " · " + route.label, href: "/admin/infra#pro-" + t.ip,
    });
  }
  const {provider,servers}=await familyOverview();
  const issues=servers.filter(s=>s.operation==="needs_attention").length;
  if(issues||provider&&(provider.level!=="ok"||provider.orphans.length||now.getTime()-provider.at>1800000))problems.push({text:"Dedicated · задач на проверку "+issues+" · NetGrid "+(provider?.level??"нет данных"),href:"/admin/dedicated"});
  if (staleNodes.length) problems.push({ text: `Нет контакта с агентом в ожидаемый срок: ${staleNodes.map((n) => n.name).join(", ")}`, href: "/admin/infra" });
  const offline = o.nodewatch?.health?.filter((n) => !n.reachable) ?? [];
  if (offline.length) problems.push({ text: "Не отвечают по TCP/443 с управляющего сервера: " + offline.map((n) => n.ip).join(", "), href: "/admin/infra" });
  if (blockedNodes.length)
    problems.push({
      text: `Проблемы доступности нод по данным blockwatch · ${blockedNodes.map((n) => `${n.name} (${n.ip}: ${n.status})`).join(", ")}`,
      href: "/admin/infra",
    });
  if (overloadedNodes.length)
    problems.push({
      text: `Перегрузка нод (клиентов ≥ порога): ${overloadedNodes.map((n) => `${n.name} (${n.onlineUsers5m}/${n.maxClients})`).join(", ")}`,
      href: "/admin/infra",
    });
  if (failedSupercell.length)
    problems.push({
      text: `Supercell (:9339) сбой рукопожатия: ${failedSupercell.map((u) => u.name).join(", ")}`,
      href: "/admin/infra",
    });
  if (supercellCollisions.length)
    problems.push({
      text: `Supercell (:9339) коллизия сигнатур: ${supercellCollisions.join("; ")}`,
      href: "/admin/infra",
    });
  if (o.cert && o.cert.daysLeft !== null && o.cert.daysLeft <= 14) problems.push({ text: `Единый сертификат истекает через ${o.cert.daysLeft} дн.`, href: "/admin/infra" });
  if (!o.cert) problems.push({ text: "На control plane нет боевого сертификата (CERT_DIR пуст или самоподписанный)", href: "/admin/infra" });
  if (o.mail.failed) problems.push({ text: `Недоставленных писем: ${o.mail.failed}`, href: "/admin/mail?state=failed" });
  if (o.webhooks.errors7d) problems.push({ text: `Ошибок обработки вебхуков за 7 дней: ${o.webhooks.errors7d}`, href: "/admin/billing?errors=1" });
  if (o.subs.past_due) problems.push({ text: `Подписок с проблемой оплаты: ${o.subs.past_due}`, href: "/admin/users?status=past_due" });

  return (
    <>
      {problems.length ? (
        <div className="note" role="status">
          <strong>Требует внимания:</strong>
          <ul className="m-0 mt-1 list-disc pl-5 text-sm">
            {problems.map((p) => (
              <li key={p.text}>
                <Link href={p.href}>{p.text}</Link>
              </li>
            ))}
          </ul>
        </div>
      ) : (
        <div className="rounded-xl border border-ok bg-ok-bg px-4 py-3 text-sm text-ok">Проблем не обнаружено: ноды на связи, сертификат в порядке, почта и вебхуки без ошибок.</div>
      )}

      <Card title="Пользователи и подписки">
        <div className="grid grid-cols-2 gap-2 sm:grid-cols-3 lg:grid-cols-6">
          <Stat label="Пользователей" value={fmtN(o.users.total)} hint={`+${o.users.new24h} за сутки · +${o.users.new7d} за неделю`} />
          <Stat label="Pro-доступ (proxy)" value={fmtN(o.proxyUsers)} hint="подписка действует" tone="ok" />
          <Stat label="active" value={fmtN(o.subs.active ?? 0)} />
          <Stat label="past_due" value={fmtN(o.subs.past_due ?? 0)} tone={o.subs.past_due ? "warn" : undefined} />
          <Stat label="cancelled" value={fmtN(o.subs.cancelled ?? 0)} hint="до конца периода" />
          <Stat label="expired / pending" value={`${fmtN(o.subs.expired ?? 0)} / ${fmtN(o.subs.pending ?? 0)}`} />
        </div>
        <div className="mt-3 flex flex-wrap gap-3 text-sm">
          <Link href="/admin/users">Все пользователи →</Link>
          <Link href="/admin/users?status=active">Активные</Link>
          <Link href="/admin/users?status=past_due">Проблема с оплатой</Link>
          <Link href="/admin/users?status=none">Без подписки</Link>
        </div>
      </Card>

      <Card title="Выручка" actions={<Link href="/admin/billing" className="text-sm">Биллинг →</Link>}>
        {o.revenue === null ? (
          <p className="m-0 text-sm text-warn">Не удалось загрузить данные о выручке.</p>
        ) : o.revenue.length ? (
          <div className="grid gap-3">
            {o.revenue.map((r) => {
              const money = (amount: string) => `${fmtN(Number(amount))} ${r.currency}`;
              return (
                <div key={r.currency} className="grid grid-cols-1 gap-2 sm:grid-cols-2 lg:grid-cols-4">
                  <Stat label="За всё время" value={money(r.total)} hint={`Платежей за всё время — ${fmtN(r.payments)}`} />
                  <Stat label="MRR" value={money(r.mrr)} hint={`Активных подписок — ${fmtN(r.subscriptions)}`} tone="ok" />
                  <Stat label="За 30 дней" value={money(r.last30)} hint={`Предыдущие 30 дней — ${money(r.previous30)}`} />
                  <Stat label="Средний чек за 30 дней" value={r.average30 === null ? "—" : money(r.average30)} hint={`Платежей за 30 дней — ${fmtN(r.payments30)}`} />
                  {r.missing > 0 && (
                    <p className="col-span-full m-0 text-xs text-warn">
                      Счетов без суммы в {r.currency} — {fmtN(r.missing)}. Они учтены только в количестве.
                    </p>
                  )}
                </div>
              );
            })}
            <p className="m-0 text-xs text-mute">
              Выручка по оплаченным счетам до комиссий. Возвраты учтены только при смене статуса счёта.
              MRR — сумма за месяц по исходным счетам действующих подписок с автопродлением, без разовых доплат.
            </p>
          </div>
        ) : (
          <p className="m-0 text-sm text-mute">Оплаченных счетов пока нет.</p>
        )}
      </Card>

      <div className="grid min-w-0 grid-cols-1 gap-5 sm:gap-6 lg:grid-cols-2">
        <Card title="DNS за 24 часа">
          <div className="grid grid-cols-2 gap-2 sm:grid-cols-3">
            <Stat label="Пользователей" value={fmtN(o.dns.users24h)} />
            <Stat label="Устройств (IP-хэшей)" value={fmtN(o.dns.devices24h)} />
            <Stat label="Запросов" value={fmtN(o.dns.queries24h)} className="col-span-2 sm:col-span-1" />
          </div>
          <p className="m-0 mt-3 text-xs text-mute">
            Динамический ACL: {fmtN(o.aclDynamic)} IP · версии policy {o.versions.policy} / acl {o.versions.acl}. Free-кластер — на <Link href="/stats">/stats</Link>.
          </p>
        </Card>
        <Card title="Вебхуки и заявки за 7 дней">
          <div className="grid grid-cols-2 gap-2 sm:grid-cols-3">
            <Stat label="Вебхуков" value={fmtN(o.webhooks.total7d)} />
            <Stat label="С ошибками" value={<Link href="/admin/billing?errors=1">{fmtN(o.webhooks.errors7d)}</Link>} />
            <Stat label="Заявок" value={<Link href="/admin/leads">{fmtN(o.leads7d)}</Link>} />
          </div>
        </Card>
      </div>

      <div className="grid min-w-0 grid-cols-1 gap-5 sm:gap-6 lg:grid-cols-2">
        <Card title="Ноды" actions={<Link href="/admin/infra" className="text-sm">Инфраструктура →</Link>}>
          <Table head={["Нода", "Тип", "IP", "Контакт"]} empty="Ноды не зарегистрированы — добавьте на странице «Инфраструктура».">
            {o.nodes.map((n) => {
              const t = nodeTargets.get(n.id)!;
              return (
                <tr key={n.id}>
                  <td className="font-semibold">
                    {n.name}
                    {!n.enabled ? <Badge tone="mute">off</Badge> : null}
                  </td>
                  <td>
                    {t.peer || t.backupDns ? <Link href={"/admin/infra#pro-" + t.ip}>{roleLabel(t)}</Link> : n.kind}
                    {t.peer && <div className="text-xs">{t.kind === "mirror" ? "→ " : "← "}{t.peer.name}</div>}
                    {t.kind === "mirror" && <div className="text-xs">{routes.get(t.ip)?.label}</div>}
                  </td>
                  <td className="whitespace-nowrap font-mono">{t.ip || "—"}</td>
                  <td className={!n.enabled ? "text-mute" : n.stale ? "text-err" : "text-ok"}>{ago(n.lastSeenAt, now)}</td>
                </tr>
              );
            })}
          </Table>
          <p className="m-0 mt-3 text-xs text-mute">
            Сертификат: {o.cert ? `${o.cert.daysLeft} дн. (до ${fmtDt(o.cert.notAfter)})` : "нет на CP"} · Почта: в очереди {o.mail.pending}, не доставлено {o.mail.failed}.
          </p>
        </Card>
        <Card title="Последние действия" actions={<Link href="/admin/audit" className="text-sm">Журнал →</Link>}>
          <Table head={["Когда", "Действие", "Детали"]} empty="Действий администратора ещё не было.">
            {o.audit.map((a) => (
              <tr key={a.id}>
                <td className="whitespace-nowrap">{fmtDt(a.at)}</td>
                <td className="font-mono text-xs">{a.action}</td>
                <td>
                  <JsonDetails summary={String((a.details as Record<string, unknown> | null)?.email ?? (a.details as Record<string, unknown> | null)?.name ?? "детали")} value={a.details} />
                </td>
              </tr>
            ))}
          </Table>
        </Card>
      </div>
    </>
  );
}
