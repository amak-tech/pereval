import { catalog } from "@/lib/catalog";
import { decodeBeacon, type BeaconResult, type CheckContextResponse } from "@/lib/diagnostics";
import type { PoolProbes } from "@/lib/proxy-routes";

export const BEACON_TIMEOUT_MS = 6000;

export async function loadCheckContext(): Promise<CheckContextResponse | null> {
  try {
    const res = await fetch("/api/check/context", {
      cache: "no-store",
      signal: AbortSignal.timeout(BEACON_TIMEOUT_MS),
    });
    return res.ok ? await res.json() : null;
  } catch {
    return null;
  }
}

export async function runBeaconProbe(checkUrl: string): Promise<BeaconResult> {
  const started = performance.now();
  try {
    const bust = `${checkUrl}${checkUrl.includes("?") ? "&" : "?"}t=${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 7)}`;
    const res = await fetch(bust, {
      mode: "cors",
      cache: "no-store",
      credentials: "omit",
      signal: AbortSignal.timeout(BEACON_TIMEOUT_MS),
    });
    const ms = Math.round(performance.now() - started);
    if (!res.ok) {
      return { state: "error", error: `HTTP ${res.status}`, ms };
    }
    const data = (await res.json()) as {
      pereval?: unknown;
      tier?: unknown;
      mode?: unknown;
    };
    return decodeBeacon(data, ms);
  } catch (err) {
    const ms = Math.round(performance.now() - started);
    const name = err instanceof Error ? err.name : "error";
    const msg = name === "TimeoutError" || name === "AbortError" ? "таймаут" : "сетевая ошибка";
    return { state: "error", error: msg, ms };
  }
}

export async function runPoolProbes(): Promise<PoolProbes> {
  const entries = await Promise.all(Object.entries(catalog.meta.proxy_checks ?? {}).map(
    async ([pool, host]) => [pool, await runBeaconProbe(`https://${host}/ping`)] as const,
  ));
  return Object.fromEntries(entries);
}
