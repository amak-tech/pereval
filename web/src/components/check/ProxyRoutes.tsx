import Link from "next/link";
import type { SwitchTarget } from "@/lib/proxy-switch-client";
import { catalog } from "@/lib/catalog";
import { BEACON_TIER_NAMES, type RouteSelections } from "@/lib/diagnostics";
import { nodeLabel, type ProxyRoute } from "@/lib/proxy-routes";

export function RouteNode({ route, pending }: { route: ProxyRoute; pending: boolean }) {
  const { tier, observed, expected } = route;
  return (
    <div className="grid gap-1 text-[13px]">
      {route.mirror && (
        <span className="text-mute">
          Вход по прогнозу DNS · <strong className="font-mono wrap-anywhere text-ink">{route.mirror.name} · {route.mirror.ip}</strong>
        </span>
      )}
      {observed && (
        <span className="text-ok">
          Подтверждён выход · <strong className="font-mono wrap-anywhere">{nodeLabel(tier, observed)}</strong>
        </span>
      )}
      {(!observed || (expected !== undefined && expected !== observed)) && (
        <span className="text-mute">
          {!observed && !pending && <span className="text-warn">Маршрут не подтверждён · </span>}
          {expected ? (
            <>Ожидается · <strong className="font-mono wrap-anywhere text-ink">{nodeLabel(tier, expected)}</strong></>
          ) : expected === null ? (
            route.backup ? "Нет доступного зеркала, DNS вернёт SERVFAIL" : "Нет свободного узла, DNS вернёт SERVFAIL"
          ) : pending ? "Проверяем маршрут…" : "Не удалось определить узел"}
        </span>
      )}
    </div>
  );
}

type RouteListProps = {
  switchTarget: SwitchTarget | null;
  region?: string | null;
  switches?: RouteSelections;
  switching: string | null;
  notice: { pool: string; text: string; error?: boolean } | null;
  onSwitch?: (pool: string, reset: boolean) => void;
  routes: ProxyRoute[];
  pending: boolean;
  inAccount?: boolean;
};

export function ProxyRouteList({ routes, pending, switchTarget, switches, switching, notice, onSwitch, region, inAccount }: RouteListProps) {
  const dedicated = routes[0]?.tier === "dedicated";
  const activeTier = switchTarget === "pro-backup" ? "pro" : switchTarget;
  return (
    <>
      <ul className="m-0 mt-3 grid list-none gap-2 p-0">
        {routes.map(route => (
          <li key={route.tier + route.pool}
            className="grid items-center gap-1 rounded-lg border border-line bg-bg px-3 py-2 sm:grid-cols-2 sm:gap-3">
            <div className="text-sm">
              <strong>{BEACON_TIER_NAMES[route.tier]}</strong>
              {dedicated ? " · Все сервисы" : <> · Пул <code>{route.pool}</code></>}
              {route.categories.length > 0 && (
                <div className="mt-0.5 text-xs text-mute">{route.categories.join(", ")}</div>
              )}
            </div>
            <RouteNode route={route} pending={pending || (route.tier === activeTier && notice?.pool === route.pool && !notice.error)} />
            {route.tier === activeTier && onSwitch && (
              <SwitchControls inAccount={inAccount} tier={route.tier} backup={route.backup} region={region}
                pool={route.pool} selection={switches?.[route.pool]} expected={route.expected} switching={switching}
                notice={notice?.pool === route.pool ? notice : null} onSwitch={onSwitch} />
            )}
          </li>
        ))}
      </ul>
      {!routes.length && <p className="m-0 text-sm text-mute">Нет доступных пулов для проверки.</p>}
    </>
  );
}

export function ProxyRoutes({ ip, signedIn, ...props }: RouteListProps & { ip?: string | null; signedIn: boolean }) {
  const { routes, pending } = props;
  const dedicated = routes[0]?.tier === "dedicated";
  return (
    <div className="card p-4 sm:p-5">
      <h3 className="m-0 text-[15px] font-semibold">
        Прокси-узлы {ip && <>для <span className="font-mono wrap-anywhere">{ip}</span></>}
      </h3>
      <p className="m-0 mt-1 text-xs text-mute">
        Проверочный HTTPS-запрос подтверждает выходной узел.
        {routes.some(r => r.backup) && " Для резервного DNS вход через зеркало указан по расчёту. Проверить IP входа можно скриптом ниже."}
        {" "}Если ответа нет или привязка изменилась, показываем, какой узел сейчас выбрал бы DNS.
        {!dedicated && " Free выбирает его по IP, Pro — по аккаунту с учётом региона."}
      </p>
      <ProxyRouteList {...props} />
      {!pending && !signedIn && routes.some(r => r.tier === "pro") && (
        <p className="m-0 mt-2 text-sm text-mute">
          <Link className="text-accent underline" href="/account/login">Войдите</Link>, чтобы увидеть ожидаемые узлы Pro и подобрать другой сервер.
        </p>
      )}
    </div>
  );
}

function SwitchControls({ inAccount, tier, backup, region, pool, selection, expected, switching, notice, onSwitch }: {
  inAccount?: boolean;
  tier: "free" | "pro";
  backup?: boolean;
  region?: string | null;
  pool: string;
  selection?: number | string;
  expected?: string | null;
  switching: string | null;
  notice: { text: string; error?: boolean } | null;
  onSwitch: (pool: string, reset: boolean) => void;
}) {
  const workers = catalog[tier]?.workers.filter(w => w.pools.includes(pool)) ?? [];
  if (workers.length < 2 && !selection) return null;
  const selectedRegion = tier === "pro" && region ? region : null;
  const canSwitch = workers.filter(w => !selectedRegion || w.region === selectedRegion).length > 1;
  return (
    <div className="grid gap-2 border-t border-line pt-2 text-xs sm:col-span-2">
      {typeof selection === "number" && (
        <p className="m-0 text-mute">
          Без новой активности выбор действует до {new Date(selection * 1000).toLocaleString("ru-RU", { dateStyle: "short", timeStyle: "short" })}.
        </p>
      )}
      {typeof selection === "string" && (
        <p className="m-0 text-mute">
          Закреплён бессрочно · <strong className="font-mono wrap-anywhere text-ink">{nodeLabel("pro", selection)}</strong>
          {expected !== undefined && selection !== expected && (
            <> Сейчас этот сервер не используется. Привязка сохранена.</>
          )}
        </p>
      )}
      {!inAccount && (
        <p className="m-0 text-mute">
          {tier === "free" ? (
            <>Выбор общий для всех устройств с этим внешним IP. Срок продлевается на 7 дней, когда DNS выдаёт адрес выбранного узла для сервиса из этого пула.</>
          ) : (
            <>Выбор действует на всех устройствах аккаунта с {backup ? "резервным" : "основным"} DNS Pro, пока вы не смените сервер или не вернёте автоматический выбор.</>
          )}
        </p>
      )}
      {selectedRegion && (!inAccount || !canSwitch) && (
        <p className="m-0 text-mute">
          {canSwitch ? "Регион подбора" : "Нет другого сервера в регионе"} — {catalog.pro?.regions?.[selectedRegion]?.name ?? selectedRegion}.{" "}
          {inAccount ? "Выберите другой регион или «Авто» выше." : (
            <Link href="/account?tab=pro#reg-h" className="text-accent underline">Изменить регион</Link>
          )}
        </p>
      )}
      {(canSwitch || selection) && <div className="flex flex-wrap items-center gap-3">
        {canSwitch && (
          <button type="button" className="btn-secondary !px-3 !py-2 !text-xs disabled:opacity-60"
            disabled={!!switching} onClick={() => onSwitch(pool, false)}>
            {switching === pool ? "Обновляем маршрут…" : "Подобрать другой сервер"}
          </button>
        )}
        {selection && (
          <button type="button" className="text-accent underline disabled:opacity-60"
            disabled={!!switching} onClick={() => onSwitch(pool, true)}>
            Вернуть автоматический выбор
          </button>
        )}
      </div>}
      {notice && <p role="status" className={`m-0 ${notice.error ? "text-warn" : "text-ok"}`}>{notice.text}</p>}
    </div>
  );
}
