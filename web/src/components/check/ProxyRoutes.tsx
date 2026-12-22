import Link from "next/link";
import { catalog } from "@/lib/catalog";
import { BEACON_TIER_NAMES } from "@/lib/diagnostics";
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

export function ProxyRoutes({ routes, ip, pending, signedIn, switches, switching, notice, onSwitch }: {
  switches?: Record<string, number>;
  switching: string | null;
  notice: { pool: string; text: string; error?: boolean } | null;
  onSwitch?: (pool: string, reset: boolean) => void;
  routes: ProxyRoute[];
  ip?: string | null;
  pending: boolean;
  signedIn: boolean;
}) {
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
            <RouteNode route={route} pending={pending || (notice?.pool === route.pool && !notice.error)} />
            {route.tier === "free" && onSwitch && (
              <FreeControls pool={route.pool} until={switches?.[route.pool]} switching={switching}
                notice={notice?.pool === route.pool ? notice : null} onSwitch={onSwitch} />
            )}
          </li>
        ))}
      </ul>
      {!routes.length && <p className="m-0 text-sm text-mute">Нет доступных пулов для проверки.</p>}
      {!pending && !signedIn && routes.some(r => r.tier === "pro" && !r.observed) && (
        <p className="m-0 mt-2 text-sm text-mute">
          <Link className="text-accent underline" href="/account/login">Войдите</Link>, чтобы увидеть ожидаемые узлы Pro.
        </p>
      )}
    </div>
  );
}

function FreeControls({ pool, until, switching, notice, onSwitch }: {
  pool: string;
  until?: number;
  switching: string | null;
  notice: { text: string; error?: boolean } | null;
  onSwitch: (pool: string, reset: boolean) => void;
}) {
  const canSwitch = catalog.free.workers.filter(w => w.pools.includes(pool)).length > 1;
  if (!canSwitch && !until) return null;
  return (
    <div className="grid gap-2 border-t border-line pt-2 text-xs sm:col-span-2">
      <p className="m-0 text-mute">
        {until
          ? `Без новой активности выбор действует до ${new Date(until * 1000).toLocaleString("ru-RU", { dateStyle: "short", timeStyle: "short" })}. `
          : "Подберём доступный сервер. "}
        Выбор общий для всех устройств с этим внешним IP. Срок продлевается на 7 дней, когда Free DNS
        выдаёт адрес выбранного сервера для сервиса из этого пула.
      </p>
      <div className="flex flex-wrap items-center gap-3">
        {canSwitch && (
          <button type="button" className="btn-secondary !px-3 !py-2 !text-xs disabled:opacity-60"
            disabled={!!switching} onClick={() => onSwitch(pool, false)}>
            {switching === pool ? "Обновляем маршрут…" : "Подобрать другой сервер"}
          </button>
        )}
        {until && (
          <button type="button" className="text-accent underline disabled:opacity-60"
            disabled={!!switching} onClick={() => onSwitch(pool, true)}>
            Вернуть автоматический выбор
          </button>
        )}
      </div>
      {notice && <p role="status" className={`m-0 ${notice.error ? "text-warn" : "text-ok"}`}>{notice.text}</p>}
    </div>
  );
}
