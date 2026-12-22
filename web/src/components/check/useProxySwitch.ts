import { useCallback, useEffect, useState, type Dispatch, type SetStateAction } from "react";
import type { BeaconResult, CheckContextResponse } from "@/lib/diagnostics";
import type { PoolProbes } from "@/lib/proxy-routes";
import { switchRoute, type SwitchTarget } from "@/lib/proxy-switch-client";

export function useProxySwitch({ context, beacon, setContext, setPoolProbes, runChecks }: {
  context: CheckContextResponse | null;
  beacon: BeaconResult | null;
  setContext: Dispatch<SetStateAction<CheckContextResponse | null>>;
  setPoolProbes: Dispatch<SetStateAction<PoolProbes | null>>;
  runChecks: () => Promise<void>;
}) {
  const [recheckAt, setRecheckAt] = useState<number | null>(null);
  const [switching, setSwitching] = useState<string | null>(null);
  const [notice, setNotice] = useState<{ pool: string; error?: boolean; text: string } | null>(null);

  const refresh = useCallback(() => {
    setRecheckAt(null);
    setNotice(null);
    void runChecks();
  }, [runChecks]);

  useEffect(() => {
    const id = window.setTimeout(refresh, 0);
    return () => window.clearTimeout(id);
  }, [refresh]);

  useEffect(() => {
    if (!recheckAt || switching) return;
    const timer = window.setTimeout(refresh, Math.max(0, recheckAt - Date.now()));
    return () => window.clearTimeout(timer);
  }, [recheckAt, refresh, switching]);

  // Используем только контур, подтверждённый DNS-маячком, без догадок по IP.
  const switchTarget: SwitchTarget | null = beacon?.state !== "ok" ? null
    : beacon.tier === "free" && context?.detectedIp?.includes(".") ? "free"
    : beacon.tier === "pro" && context?.account?.mode === "proxy"
      ? beacon.route === "backup" ? "pro-backup" : beacon.route === "primary" ? "pro" : null
      : null;
  const switches = switchTarget === "free" ? context?.free.switches
    : switchTarget === "pro-backup" ? context?.account?.backupSwitches : context?.account?.switches;

  async function changeRoute(pool: string, reset: boolean) {
    if (!switchTarget || !switches || switching) return;
    setNotice(null);
    setSwitching(pool);
    try {
      const { route, until, pinned, ttl } = await switchRoute(switchTarget, pool, reset);
      setContext(prev => {
        if (!prev) return prev;
        const updated = { ...switches };
        const selected = pinned ?? until;
        if (selected != null) updated[pool] = selected;
        else delete updated[pool];
        if (switchTarget === "free") {
          return { ...prev, free: { ...prev.free, switches: updated, routes: { ...prev.free.routes, [pool]: route } } };
        }
        if (!prev.account) return prev;
        const { account } = prev;
        const patch = switchTarget === "pro-backup"
          ? { backupSwitches: updated, backupRoutes: { ...account.backupRoutes, [pool]: route } }
          : { switches: updated, routes: { ...account.routes, [pool]: route } };
        return { ...prev, account: { ...account, ...patch } };
      });
      // Предыдущая HTTPS-проба относится к старому маршруту.
      setPoolProbes(prev => {
        const next = { ...prev };
        delete next[pool];
        return next;
      });
      setRecheckAt(Date.now() + (ttl + 2) * 1000);
      setNotice({ pool, text: (reset ? "Вернули автоматический выбор." : "Сервер изменён.") +
        ` Проверим маршрут через ${ttl + 2} с. После проверки откройте сервис заново.` });
    } catch (err) {
      setNotice({ pool, error: true, text: err instanceof Error ? err.message : "Не удалось сменить сервер." });
    } finally {
      setSwitching(null);
    }
  }

  return { recheckAt, switching, notice, switchTarget, switches, changeRoute, refresh };
}
