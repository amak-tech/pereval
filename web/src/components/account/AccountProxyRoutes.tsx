import Link from "next/link";
import { useCallback, useState } from "react";
import { ProxyRouteList } from "@/components/check/ProxyRoutes";
import { useProxySwitch } from "@/components/check/useProxySwitch";
import { loadCheckContext, runBeaconProbe, runPoolProbes } from "@/lib/check-probes";
import type { BeaconResult, CheckContextResponse } from "@/lib/diagnostics";
import { proxyRoutes, type PoolProbes } from "@/lib/proxy-routes";

export function AccountProxyRoutes({ busy, onSwitching }: {
  busy: boolean;
  onSwitching: (switching: boolean) => void;
}) {
  const [context, setContext] = useState<CheckContextResponse | null>(null);
  const [beacon, setBeacon] = useState<BeaconResult | null>(null);
  const [poolProbes, setPoolProbes] = useState<PoolProbes | null>(null);

  const runChecks = useCallback(async () => {
    setPoolProbes(null);
    const ctx = await loadCheckContext();
    const result = ctx?.account?.mode === "proxy" ? await runBeaconProbe(ctx.checkUrl) : null;
    const probes = result?.state === "ok" && result.tier === "pro" ? await runPoolProbes() : {};
    setContext(ctx);
    setBeacon(result);
    setPoolProbes(probes);
  }, []);
  const { switching, notice, switchTarget, switches, changeRoute, refresh } = useProxySwitch({
    context, beacon, setContext, setPoolProbes, runChecks,
  });

  async function selectServer(pool: string, reset: boolean) {
    onSwitching(true);
    try {
      await changeRoute(pool, reset);
    } finally {
      onSwitching(false);
    }
  }

  const pending = poolProbes === null;
  const pro = switchTarget === "pro" || switchTarget === "pro-backup";
  const routes = pro && beacon ? proxyRoutes(context, beacon, poolProbes ?? {}).filter(r => r.tier === "pro") : [];
  const problem = !context?.account ? "Не удалось получить данные аккаунта. Обновите страницу."
    : context.account.mode !== "proxy" ? "Для смены сервера нужен активный доступ Pro."
    : !pro ? "Не удалось определить DNS Pro. Включите на этом устройстве DNS из настроек этого аккаунта и повторите проверку."
    : !switches ? "Смена сервера временно недоступна. Повторите проверку позже."
    : null;

  return (
    <fieldset className="mt-5 min-w-0 border-0 border-t border-line p-0 pt-4" disabled={busy}>
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h3 className="m-0 text-base font-semibold">Прокси-серверы</h3>
        <button type="button" className="text-xs text-accent underline disabled:opacity-60"
          disabled={pending || !!switching} onClick={refresh}>
          {pending ? "Проверяем маршруты…" : "Проверить ещё раз"}
        </button>
      </div>
      {!pending && (problem ? (
        <p role="status" className="mt-2 text-sm text-mute">
          {problem} <Link href="/check" className="text-accent underline">Открыть диагностику</Link>
        </p>
      ) : (
        <>
          <p className="mt-1 text-sm text-mute">
            Если сервис не открывается, подберите другой сервер для его пула.
            Выбор действует на всех устройствах аккаунта с {switchTarget === "pro-backup" ? "резервным" : "основным"} DNS Pro
            до смены сервера или возврата к автоматическому выбору.
          </p>
          <ProxyRouteList inAccount routes={routes} pending={false} region={context?.account?.preferredRegion}
            switchTarget={switchTarget} switches={switches} switching={switching} notice={notice} onSwitch={selectServer} />
        </>
      ))}
    </fieldset>
  );
}
