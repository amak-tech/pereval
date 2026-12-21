import Link from "next/link";
import { ChevronDown } from "lucide-react";
import { ActionButton } from "@/components/admin/actions";
import { Card, JsonDetails, ago, fmtD, fmtDt, fmtN } from "@/components/admin/ui";
import { agentStale, type listNodes } from "@/lib/admin";
import { formatProRelay } from "@/jobs/pro-relay";
import { nodeInventory, proBackup, tiers } from "@/jobs/node-targets";
import { probeMethod, type BlockWatchReport } from "@/jobs/blockwatch";
import type { NodeLoadEntry, NodeWatchReport } from "@/jobs/nodewatch";
import { catalog } from "@/lib/catalog";
import { currentProbe, mirrorStatuses, roleLabel } from "./mirror-status";

type Props = {
  nodes: Awaited<ReturnType<typeof listNodes>>;
  now: Date;
  load: NodeWatchReport | null;
  block: BlockWatchReport | null;
};

const statusLabels = {
  ok: "Доступен", blocked: "Возможна блокировка", degraded: "Есть ошибки",
  skewed: "Перекос трафика", down: "Нет данных", unknown: "Нет данных",
};
const columns = "md:grid-cols-[1.65fr_1.2fr_1fr_1.45fr_1fr_1rem] md:gap-3";
const mobileLabel = "block text-xs text-mute md:hidden";

function serverRows({ nodes, now, load, block }: Props) {
  const age = (time?: string) => time ? now.getTime() - Date.parse(time) : Infinity;
  const inventory = nodeInventory(nodes);
  const routes = mirrorStatuses(inventory, now, load, block);
  return inventory.map(({ target: t, registrations, monitor, enabled }) => {
    const matches = (entry: { tier: string; ip: string }) => entry.tier === t.tier && entry.ip === t.ip;
    const health = monitor ? load?.health?.find(matches) : undefined;
    const stats = monitor ? load?.nodes.find(matches) : undefined;
    const route = t.kind === "mirror" ? routes.get(t.ip) : undefined;
    const entry = monitor ? currentProbe(t, block?.nodes.find(matches)) : undefined;
    // Older reports inferred Pro availability from traffic alone.
    const ru = entry?.probeTcp443 || entry?.method ? entry : undefined;
    const stale = !!health && age(load?.checkedAt) > 3 * 60_000;
    const ruStale = !!ru && age(ru.checkedAt) > 40 * 60_000;
    const contactLost = registrations.some((n) => agentStale(n, now));
    const config = t.tier === "dedicated"
      ? registrations.find((n) => n.enabled)?.lastHealth as { state?: string; configVersion?: number } | null
      : null;
    const problem = enabled && (route?.ok === false || !monitor || stale || health?.reachable === false ||
      stats?.overloaded || stats?.reachable === false || ruStale || (ru && ru.status !== "ok") ||
      contactLost || config?.state === "failed");
    return { t, route, registrations, enabled, monitor, health, stale, ru, ruStale, stats, problem, contactLost, config };
  });
}

function LoadCell({ stats, stale }: { stats?: NodeLoadEntry; stale: boolean }) {
  return (
    <span className={stats?.overloaded || stats?.reachable === false ? "text-warn" : ""}>
      <span className={mobileLabel}>Клиенты · 5 мин</span>
      {!stats ? "—" : stale ? "Устарело" : stats.onlineUsers5m === null ? "Нет данных" : fmtN(stats.onlineUsers5m) + " / " + fmtN(stats.maxClients)}
      {stats && !stale && (
        <span className="block text-xs">
          {stats.overloaded && <span className="block">Перегрузка</span>}
          {stats.activeConnections !== null && "TCP · " + fmtN(stats.activeConnections)}
        </span>
      )}
    </span>
  );
}

export function ServerGroups(props: Props) {
  const { now, load, block } = props;
  const rows = serverRows(props);
  const mirrors = rows.filter(r => r.route);
  const groups = Object.entries(tiers).map(([id, title]) => {
    const servers = rows.filter(({ t }) => t.tier === id)
      .sort((a, b) => Number(b.problem) - Number(a.problem) || Number(b.enabled) - Number(a.enabled));
    return { id, title, servers, problems: servers.filter((s) => s.problem).length };
  });
  return (
    <>
      <Card title="Состояние серверов" actions={<>
        <Link className="text-sm" href="/admin/infra/blockwatch">История за 72 часа</Link>
        <ActionButton action={{ action: "blockwatch.check" }}>Проверить доступность</ActionButton>
      </>}>
        <nav className="grid grid-cols-3 gap-1 sm:gap-2" aria-label="Серверы по тарифам">
          {groups.map(({ id, title, servers, problems }) => (
            <a key={id} href={"#" + id} className="rounded-lg border border-line bg-bg px-2 py-2 hover:border-accent sm:px-4">
              <strong className="block text-xs sm:text-base">{title} · {servers.length}</strong>
              <span className={problems ? "text-xs text-warn" : "text-xs text-mute"}>
                {problems ? "Проверить " + problems : "На связи " + servers.filter((s) => s.health?.reachable && !s.stale).length}
              </span>
            </a>
          ))}
        </nav>
        <div className="mt-3 flex flex-wrap gap-x-6 gap-y-1 text-xs text-mute">
          <span>TCP/443 с управляющего сервера · каждую минуту · {fmtDt(load?.checkedAt)}</span>
          <span>Из РФ и HTTPS через Pro и Dedicated с CP · каждые 30 минут · {fmtDt(block?.checkedAt)}</span>
        </div>
        <p className="m-0 mt-1 text-xs text-mute">
          CP сверяет адрес выхода через каждый пул Pro и через каждый активный Dedicated.
          На выходных узлах для точек в РФ временно открывается HTTPS-маячок.
          Без подтверждения открытия остаётся ICMP для Pro или TCP/443 для Dedicated.
          Раскройте строку для диагностики и управления.
        </p>
      </Card>
      {groups.map(({ id, title, servers, problems }) => (
        <Card key={id} id={id} title={title + " · " + servers.length} actions={
          <>
            {problems > 0 && <span className="text-sm text-warn">Требуют проверки · {problems}</span>}
            {id === "dedicated" && <Link className="text-sm" href="/admin/dedicated">Управление VPS →</Link>}
          </>
        }>
          {id === "pro" && proBackup && (
            <div className="mb-3 rounded-lg bg-bg px-3 py-2 text-sm">
              <strong>Российские зеркала · подтверждено {mirrors.filter(r => r.route?.ok).length}/{mirrors.length}</strong>
              <div className="break-words">Резервный DNS · {proBackup.domain} · {proBackup.publish ? "доступен в кабинете" : "до публикации в кабинете"}</div>
              <div className="text-xs text-mute">
                Проверки HTTP и TLS с резервного DNS · {load?.backup ? fmtDt(new Date(load.backup.updated_at * 1000)) : "нет данных"}.
                {" "}Выход проверяется по HTTPS с CP. Для зеркал из внешних сетей РФ проверяется только ICMP.
              </div>
            </div>
          )}
          {!servers.length ? <p className="m-0 text-sm text-mute">Нет серверов</p> : (
            <div className={"hidden px-2 pb-2 text-xs font-medium text-mute md:grid " + columns}>
              <span>Сервер / IP</span><span>Роль / пулы</span><span>С CP</span><span>Из РФ</span><span>{id === "dedicated" ? "Конфигурация" : id === "pro" && proBackup ? "Клиенты · 5 мин / маршрут" : "Клиенты · 5 мин"}</span>
            </div>
          )}
          {servers.map(({ t, route, registrations, enabled, monitor, health, stale, ru, ruStale, stats, contactLost, config }) => {
            const method = ru?.method ?? probeMethod(t);
            const probe = ru?.ruProbe;
            const skew = ru?.trafficSkew;
            const relays = ru?.dedicatedHttps ? [ru.dedicatedHttps] : ru?.proHttps;
            const confirmed = relays?.filter(r => r.ok).length ?? 0;
            const ruLabel = ru?.publicProbe?.error ? "Нет подтверждения"
              : relays && !probe?.responded ? "Нет данных"
              : (relays || ru?.status === "down") && probe?.responded
              ? probe.ok === 0 ? "Нет ответа" : probe.ok === probe.total ? "Доступен" : "Частично"
              : ru && statusLabels[ru.status];
            const ruOk = relays ? !ru?.publicProbe?.error && probe?.responded && probe.ok === probe.total : ru?.status === "ok";
            const role = roleLabel(t);
            const region = t.peer?.region && (catalog.pro?.regions?.[t.peer.region]?.name ?? t.peer.region);
            const inactive = !enabled ? "Отключён" : !monitor ? "Нет публичного IPv4" : null;
            return (
              <details id={t.ip ? t.tier + "-" + t.ip : undefined} key={t.ip || t.name}
                className="group scroll-mt-20 border-t border-line open:bg-bg target:bg-panel-elevated">
                <summary className={"grid cursor-pointer list-none grid-cols-2 items-center gap-2 px-2 py-3 text-sm hover:bg-panel-elevated [&::-webkit-details-marker]:hidden " + columns}>
                  <span className="min-w-0 break-all font-semibold">{t.name}
                    <span className="block font-mono text-xs font-normal text-mute">{t.ip || "Без IP"}</span>
                  </span>
                  <span className="min-w-0 break-words">{role}
                    <span className="block text-xs text-mute">{t.pools.join(", ")}</span>
                    {t.peer && <span className="block break-words text-xs">
                      {t.kind === "mirror" ? "Выход → " : "Зеркало ← "}{t.peer.name}{region && " · " + region}
                      <span className="block font-mono text-mute">{t.peer.ip}</span>
                    </span>}
                    {contactLost && <span className="block text-xs text-warn">Давно нет контакта</span>}
                  </span>
                  <span className={inactive || !health ? "text-mute" : stale ? "text-warn" : health.reachable ? "text-ok" : "font-semibold text-err"}>
                    <span className={mobileLabel}>С CP</span>
                    {inactive ?? (!health ? "Ожидание" : stale ? "Устарело" : health.reachable ? "На связи" : "Нет ответа")}
                    {health && <span className="block text-xs text-mute">TCP/443 · {stale || health.latencyMs === null ? fmtDt(load?.checkedAt) : health.latencyMs + " мс"}</span>}
                    {relays && <span className={"block text-xs " + (!ruStale && confirmed === relays.length ? "text-ok" : "text-warn")}>
                      HTTPS · {ruStale ? "Устарело" : confirmed + "/" + relays.length}
                    </span>}
                  </span>
                  <span className={!ru ? "text-mute" : ruStale ? "text-warn" : ruOk ? "text-ok" : "font-medium text-warn"}>
                    <span className={mobileLabel}>Из РФ</span>
                    {inactive ? "—" : !ru ? "Ожидание" : ruStale ? "Устарело" : ruLabel}
                    {monitor && <span className="block text-xs text-mute">{method}{probe?.responded ? " · " + probe.ok + "/" + probe.total : ""}</span>}
                  </span>
                  {route ? (
                    <span className={route.ok ? "text-ok" : enabled ? "text-warn" : "text-mute"}>
                      <span className={mobileLabel}>Маршрут</span>
                      {route.label}
                    </span>
                  ) : t.tier === "dedicated" ? (
                    <span className={config?.state === "failed" ? "text-err" : ""}>
                      <span className={mobileLabel}>Конфигурация</span>
                      {config?.state === "failed" ? "Ошибка" : config?.state === "applied" ? "Применена" : "—"}
                      {typeof config?.configVersion === "number" && <span className="block text-xs text-mute">v{config.configVersion}</span>}
                    </span>
                  ) : <LoadCell stats={stats} stale={stale} />}
                  <ChevronDown size={16} className="justify-self-end text-mute group-open:rotate-180" />
                </summary>
                <div className="grid gap-3 px-3 pb-4 pt-1 text-sm md:grid-cols-2">
                  <div className="min-w-0 break-words">
                    <strong>Диагностика</strong>
                    {monitor && <Link className="ml-3 text-xs" href={"/admin/infra/blockwatch?method=all&ip=" + encodeURIComponent(t.ip)}>История узла</Link>}
                    {t.peer && <div>
                      {t.kind === "mirror" ? "Выход → " : "Зеркало ← "}
                      <a href={"#pro-" + t.peer.ip}>{t.peer.name} · {t.peer.ip}</a> · nginx stream + mTLS
                    </div>}
                    {route?.detail && <div>{route.detail}</div>}
                    {health && <div>TCP/443 · {fmtDt(load?.checkedAt)} · {health.reachable ? "есть ответ" : "нет ответа"}</div>}
                    {relays && <div className="my-2">
                      <strong>HTTPS через {tiers[t.tier]} с CP</strong>
                      {ruStale && <span className="text-warn"> · Устарело</span>}
                      {relays.map(r => <div key={r.pool} className={r.ok ? "" : "text-warn"}>
                        {formatProRelay(r)}
                        {r.host && <div className="text-xs text-mute">{r.host}/ping</div>}
                      </div>)}
                    </div>}
                    {ru && <div>Blockwatch · {fmtDt(ru.checkedAt)} · {ru.reason}</div>}
                    {ru?.publicProbe && <div className="mt-2"><strong>{method} из РФ</strong>
                      <div className="text-xs text-mute">{ru.publicProbe.host}/ping</div>
                      {ru.publicProbe.error && <div className="text-warn">{ru.publicProbe.error}</div>}
                      {ru.publicProbe.closed && <div>{t.tier === "dedicated" ? "Сервер" : "Воркер"} подтвердил закрытие</div>}
                    </div>}
                    {probe?.error && <div>{probe.error}</div>}
                    {probe?.nodes.map((n, i) => <div key={i} className="text-xs text-mute">
                      {n.node} · {n.ok === null ? n.error || "нет данных" : !n.ok ? n.error : n.latencyMs === null ? "есть ответ" : n.latencyMs + " мс"}
                    </div>)}
                    {ru?.dns && <div className="mt-2">
                      <strong>DNS · {t.tier === "pro" ? "без ключа ожидается REFUSED или адрес маячка для привязанного IP" : "проверка A-записи маячка"}</strong>
                      {Object.entries(ru.dns).map(([protocol, result]) => <div key={protocol}>
                        {protocol} · {result.ok}/{result.total} · {result.error}
                        {result.nodes.map((n, i) => <div key={i} className="text-xs text-mute">
                          {n.node} · {n.answer && n.answer + " · "}{n.error || (n.ok ? n.latencyMs === null ? "ответ получен" : n.latencyMs + " мс" : "нет данных")}
                        </div>)}
                      </div>)}
                    </div>}
                    {ru?.control && <div>Контроль {method} · Германия · {ru.control.ok ? "есть ответ" : ru.control.error || "нет ответа"}</div>}
                    {stats?.stream5m && !stale && <div className="mt-2 text-xs">
                      <strong>nginx · за 5 минут</strong>
                      <div>Завершено {stats.stream5m.sessions} · двусторонний обмен {stats.stream5m.exchange} · ошибки upstream {stats.stream5m.upstream_error}</div>
                      <div>Пустое SNI около 5 с · {stats.stream5m.preread_timeout}. Прочие пустые · {stats.stream5m.empty_sni}. Нет значения · {stats.stream5m.missing_sni}.</div>
                      <div className="text-mute">Данные по всему узлу. Пустое SNI не указывает домен и причину обрыва.</div>
                    </div>}
                    {skew && <div className={skew.skewed ? "text-warn" : ""}>Пул {skew.pool} · {skew.onlineUsers5m} клиентов · база {skew.baseline} · {Math.round(skew.ratio * 100)}% с учётом веса</div>}
                    {ru?.alertedAt && <div>Уведомление · {fmtDt(ru.alertedAt)}</div>}
                    {stats?.alertedAt && <div>Уведомление о нагрузке · {fmtDt(stats.alertedAt)}</div>}
                  </div>
                  <div className="grid min-w-0 gap-3">
                    {!registrations.length && <span className="text-mute">Из каталога, без регистрации на CP</span>}
                    {registrations.map((n) => (
                      <div key={n.id} className="min-w-0 break-words">
                        <strong>{n.name}</strong> · {n.kind} · {n.enabled ? "с " + fmtD(n.createdAt) : "отключена"}
                        {n.tenantUserId && <div><Link href={"/admin/users/" + n.tenantUserId}>Арендатор {n.tenantUserId.slice(0, 8)}…</Link></div>}
                        <div className={agentStale(n, now) ? "text-warn" : "text-mute"}>
                          {n.kind === "free_primary" ? "Запрос сертификата (раз в час)" : "Контакт агента"} · {ago(n.lastSeenAt, now)} · {fmtDt(n.lastSeenAt)}
                        </div>
                        {n.lastHealth != null && <JsonDetails summary="Данные ноды" value={n.lastHealth} />}
                        <div className="mt-2 flex flex-wrap gap-2">
                          <ActionButton action={{ action: "node.enabled", id: n.id, enabled: !n.enabled }} confirm={n.enabled ? `Отключить ноду ${n.name}? Её запросы к CP будут отвергаться (401).` : undefined}>
                            {n.enabled ? "Отключить" : "Включить"}
                          </ActionButton>
                          <ActionButton action={{ action: "node.delete", id: n.id }} variant="danger" confirm={`Удалить ноду ${n.name} безвозвратно? Секрет перестанет работать.`}>
                            Удалить
                          </ActionButton>
                        </div>
                      </div>
                    ))}
                  </div>
                </div>
              </details>
            );
          })}
        </Card>
      ))}
    </>
  );
}
