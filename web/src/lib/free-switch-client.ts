export type SwitchResult = { route: string | null; until: number | null; ttl: number };

async function send<T>(body: Record<string, string>): Promise<T> {
  const res = await fetch("/api/check/switch", {
    method: "POST", headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body), signal: AbortSignal.timeout(6000),
  }).catch(() => null);
  const data = await res?.json().catch(() => null);
  if (!res?.ok || !data) throw new Error(data?.message ?? "Не удалось получить ответ. Повторите диагностику.");
  return data;
}

export async function switchFreeRoute(pool: string, reset: boolean): Promise<SwitchResult> {
  if (reset) return send({ action: "reset", pool });
  const { hosts } = await send<{ hosts: string[] }>({ action: "prepare", pool });
  const abort = new AbortController();
  const timer = setTimeout(() => abort.abort(), 6000);
  let winner;
  try {
    winner = await Promise.any(hosts.map(async host => {
      const res = await fetch(`https://${host}/ping`, {
        cache: "no-store", redirect: "error", credentials: "omit", signal: abort.signal,
      });
      const data = await res.json();
      if (!res.ok || data.tier !== "free" || data.mode !== "proxy" || !data.receipt) throw new Error();
      return { host, receipt: String(data.receipt) };
    }));
  } catch {
    throw new Error("Другие серверы не ответили. Проверьте, что браузер и устройство используют Free DNS с одного внешнего IP.");
  } finally {
    clearTimeout(timer);
    abort.abort();
  }
  return send({ action: "apply", pool, ...winner });
}
