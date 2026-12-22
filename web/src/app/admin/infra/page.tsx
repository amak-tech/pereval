import { nodeAdminAlertsEnabled, proBackup } from "@/jobs/node-targets";
import type { Metadata } from "next";
import { requireAdminPage } from "@/lib/admin-auth";
import { getBlockWatchStatus, getDefaultNodeMaxClients, getNodeWatchStatus, getSupercellWatchStatus, listNodes } from "@/lib/admin";
import { ServerGroups } from "./ServerGroups";
import { SUPERCELL_UPSTREAMS } from "@/jobs/supercellwatch";
import { policyVersion } from "@/lib/policy";
import { aclVersion, buildAclSnapshot } from "@/lib/acl";
import { certStatus, renewCommand, acmeTxtRecords } from "@/jobs/certwatch";
import { env } from "@/lib/env";
import { catalog, totalDomains, totalServices } from "@/lib/catalog";
import { Card, Stat, Table, Mono, fmtD, fmtDt, fmtN } from "@/components/admin/ui";
import { ActionButton, AddNodeForm, NodeMaxClientsForm } from "@/components/admin/actions";
import { Badge } from "@/components/Section";

export const metadata: Metadata = { title: "Инфраструктура" };
export const dynamic = "force-dynamic";

export default async function AdminInfraPage() {
  await requireAdminPage();
  const now = new Date();
  const [nodes, policyV, aclV, acl, cert, defaultMaxClients, nodewatch, blockwatch, supercellwatch] = await Promise.all([
    listNodes(),
    policyVersion(),
    aclVersion(),
    buildAclSnapshot(now),
    certStatus(now),
    getDefaultNodeMaxClients(),
    getNodeWatchStatus(),
    getBlockWatchStatus(),
    getSupercellWatchStatus(),
  ]);
  const e = env();
  const certTone = cert.daysLeft === null ? "err" : cert.daysLeft <= 7 ? "err" : cert.daysLeft <= 25 ? "warn" : "ok";
  return (
    <>
      <ServerGroups nodes={nodes} now={now} load={nodewatch} block={blockwatch} />
      <Card
        title="Управление нодами"
        actions={
          <>
            <ActionButton action={{ action: "nodes.push", what: "policy" }}>Разослать политику</ActionButton>
            <ActionButton action={{ action: "nodes.push", what: "acl" }}>Разослать ACL</ActionButton>
          </>
        }
      >
        <p className="m-0 mb-3 text-xs text-mute">
          Политика v{policyV} · ACL v{aclV} · {fmtN(acl.static.length)} статических и {fmtN(acl.dynamic.length)} динамических IP.{" "}
          <a href="/api/admin/snapshot?kind=policy" target="_blank" rel="noopener">
            policy.json
          </a>{" "}
          ·{" "}
          <a href="/api/admin/snapshot?kind=acl" target="_blank" rel="noopener">
            acl.json
          </a>
        </p>
        <details className="border-t border-line py-3">
          <summary className="cursor-pointer text-sm font-semibold">Зарегистрировать ноду</summary>
          <div className="mt-3"><AddNodeForm /></div>
        </details>
        <details className="border-t border-line pt-3">
          <summary className="cursor-pointer text-sm font-semibold">Порог нагрузки и уведомления</summary>
          <p className="my-3 text-sm text-mute">
            Письма о проверках нод и нагрузке для Free {nodeAdminAlertsEnabled("free") ? "включены" : "отключены"}
            {catalog.pro && `, для Pro ${nodeAdminAlertsEnabled("pro") ? "включены" : "отключены"}`}.
            Настройка <code>node_admin_alerts</code> в конфигурации кластера не влияет на сами проверки.
          </p>
          <p className="my-3 text-sm text-mute">
            При достижении лимита клиентов письмо повторяется через {e.NODE_ALERT_COOLDOWN_MINUTES} мин.
            При снижении нагрузки до 80% отсчёт сбрасывается. Интервал уведомлений о сетевых сбоях — {e.BLOCK_ALERT_COOLDOWN_MINUTES} мин.
          </p>
          <NodeMaxClientsForm defaultMaxClients={defaultMaxClients} />
        </details>
      </Card>

      <Card title="Рукопожатия Supercell (:9339, supercellwatch)">
        <p className="m-0 mb-3 text-xs text-mute">
          Задача <code>supercellwatch</code> раз в 12 часов проверяет рукопожатия <code>ClientHello (10100)</code> со всеми апстримами Supercell на порту <code>9339</code> и уведомляет администратора при смене версий, коллизиях или сбоях.
          {supercellwatch?.checkedAt ? ` Последняя проверка: ${fmtDt(new Date(supercellwatch.checkedAt))}.` : " Опрос ещё не выполнялся."}
        </p>
        <Table head={["Игра", "Апстрим", "Major / MsgVer", "Билд", "Задержка", "Статус"]} empty="Апстримы не заданы.">
          {(
            supercellwatch?.upstreams ??
            SUPERCELL_UPSTREAMS.map((s) => ({
              id: s.id,
              name: s.name,
              host: s.host,
              port: s.port,
              ok: true,
              major: s.expectedMajor,
              msgVersion: s.expectedMsgVersion,
              version: null,
              sha: null,
              latencyMs: null,
              error: null,
              pending: true,
            }))
          ).map((u) => (
            <tr key={u.id}>
              <td className="font-semibold">{u.name}</td>
              <td className="max-md:col-span-2">
                <Mono className="md:whitespace-nowrap">
                  {u.host}:{u.port}
                </Mono>
              </td>
              <td className="font-mono">{u.major !== null ? `${u.major} / v${u.msgVersion ?? "?"}` : "—"}</td>
              <td className="font-mono text-xs">{u.version ?? "—"}</td>
              <td>{u.latencyMs !== null ? `${u.latencyMs} мс` : "—"}</td>
              <td>
                {"pending" in u && u.pending ? (
                  <span className="text-mute">эталон (до опроса)</span>
                ) : u.ok ? (
                  <Badge tone="ok">норма</Badge>
                ) : (
                  <span title={u.error ?? undefined}>
                    <Badge tone="warn">ошибка</Badge>
                  </span>
                )}
              </td>
            </tr>
          ))}
        </Table>
      </Card>

      <Card title="Единый сертификат">
        <div className="grid grid-cols-2 gap-2 sm:grid-cols-3">
          <Stat label="Эталон" value={cert.source === "cp" ? "файл на CP" : cert.source === "tls" ? "TLS сайта" : "не найден"} hint={cert.source === "cp" ? e.CERT_DIR : undefined} tone={cert.source ? undefined : "err"} />
          <Stat label="Осталось дней" value={cert.daysLeft ?? "?"} hint={cert.notAfter ? `до ${fmtD(cert.notAfter)}` : undefined} tone={certTone} />
          <Stat label="Имена" value={<span className="text-sm">{cert.names.join(", ") || "?"}</span>} className="col-span-2 sm:col-span-1" />
        </div>
        <div className="mt-3">
          <Table head={["Хост", "Отдаёт до", "Дней", "Совпадает с эталоном"]}>
            {cert.hosts.map((h) => (
              <tr key={h.host}>
                <td className="font-mono">{h.host}</td>
                <td>{h.peer ? fmtD(h.peer.notAfter) : <span className="text-err">недоступен</span>}</td>
                <td>{h.daysLeft ?? "—"}</td>
                <td>{h.current === null ? "—" : h.current ? <Badge tone="ok">текущий</Badge> : <Badge tone="warn">старый сертификат</Badge>}</td>
              </tr>
            ))}
          </Table>
        </div>
        <p className="m-0 mt-3 break-words text-xs text-mute">
          Продление вручную на CP: <code className="chip">{renewCommand()}</code>; TXT-записи: {acmeTxtRecords().join("; ")}. Ноды заберут сертификат по таймеру в течение часа.
        </p>
      </Card>

      <Card title="Окружение control plane">
        <dl className="m-0 grid grid-cols-1 gap-x-6 gap-y-1 text-sm sm:grid-cols-2">
          {[
            ["PUBLIC_ORIGIN", e.PUBLIC_ORIGIN],
            ["Free DNS", `${catalog.free.domain} → ${e.FREE_DNS_IP}`],
            ["Pro DNS", `${catalog.pro?.domain ?? e.PRO_DOMAIN} → ${catalog.pro?.dns_ip || e.PRO_DNS_IP || "?"}`],
            ["Резервный DNS Pro · Россия", proBackup ? proBackup.domain + " → " + proBackup.dns_ip : "не настроен"],
            ["Каталог", `${totalServices()} сервисов, ${catalog.categories.length} категорий, ${totalDomains()} доменов (services.yaml)`],
            ["Grace / ACL TTL / IP на аккаунт", `${e.GRACE_DAYS} дн. / ${e.ACL_DYNAMIC_TTL_MINUTES} мин / ${e.MAX_BOUND_IPS}`],
            ["Google OAuth", e.AUTH_GOOGLE_ID ? "включён" : "выключен"],
            ["Яндекс OAuth", e.AUTH_YANDEX_ID ? "включён" : "выключен"],
            ["Globalping (blockwatch)", e.GLOBALPING_TOKEN ? "с токеном (500 проб/ч)" : "без токена (250 проб/ч)"],
            ["SMTP", `${e.SMTP_HOST}:${e.SMTP_PORT} (${e.SMTP_USERNAME ? "с авторизацией" : "без логина"}) от ${e.MAIL_FROM}`],
            ["Админы", [...new Set(`${e.ADMIN_EMAILS},${e.ADMIN_EMAIL}`.split(",").map((s) => s.trim()).filter(Boolean))].join(", ")],
          ].map(([k, v]) => (
            <div key={k} className="flex flex-col gap-0.5 border-b border-line py-2 sm:flex-row sm:items-baseline sm:justify-between sm:gap-3 sm:py-1.5">
              <dt className="shrink-0 text-xs text-mute sm:text-sm">{k}</dt>
              <dd className="m-0 min-w-0 break-words font-semibold sm:text-right">{v}</dd>
            </div>
          ))}
        </dl>
      </Card>
    </>
  );
}
