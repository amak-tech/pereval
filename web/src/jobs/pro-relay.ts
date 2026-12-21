import https from "node:https";
import { catalog } from "@/lib/catalog";
import type { NodeTarget } from "./node-targets";

export type ProRelayResult = {
  exitIp?: string;
  pool: string;
  host: string | null;
  ok: boolean | null;
  stage: "config" | "tcp" | "tls" | "http" | "beacon";
  latencyMs: number | null;
  error: string | null;
};

export function matchesRelay(body: string, tier: "free" | "pro" | "dedicated", ip: string): boolean {
  try {
    const data = JSON.parse(body);
    return data?.pereval === true && data.tier === tier && data.mode === "proxy" && data.nodeIp === ip;
  } catch {
    return false;
  }
}

// Pin the TCP destination and verify the certificate against the beacon hostname
// sent in SNI and Host. Never follow redirects.
export function probeRelay(
  ip: string, pool: string, host: string,
  { port = 443, ca, timeoutMs = 8_000, tier = "pro", expectedIp = ip }: { expectedIp?: string; tier?: "pro" | "dedicated"; port?: number; ca?: string; timeoutMs?: number } = {},
): Promise<ProRelayResult> {
  const started = performance.now();
  const signal = AbortSignal.timeout(timeoutMs);
  return new Promise(resolve => {
    let stage: ProRelayResult["stage"] = "tcp";
    function finish(error: string | null) {
      resolve({ pool, host, stage, ok: error === null, latencyMs: Math.round(performance.now() - started), error });
    }
    const req = https.get({
      hostname: ip, port, servername: host, path: "/ping", agent: false, signal,
      rejectUnauthorized: true, ca,
      headers: { Host: host, Accept: "application/json", "Cache-Control": "no-cache" },
    }, res => {
      res.on("error", () => finish(signal.aborted ? "Таймаут HTTPS" : "Обрыв ответа HTTP"));
      if (res.statusCode !== 200) {
        finish("HTTP " + res.statusCode);
        res.destroy();
        return;
      }
      const chunks: Buffer[] = [];
      let size = 0;
      res.on("data", (chunk: Buffer) => {
        size += chunk.length;
        if (size > 4096) {
          finish("Слишком большой ответ маячка");
          res.destroy();
        } else chunks.push(chunk);
      });
      res.on("end", () => {
        stage = "beacon";
        finish(matchesRelay(Buffer.concat(chunks).toString("utf8"), tier, expectedIp)
          ? null : "Маячок не подтвердил выход через этот узел");
      });
    });
    req.on("socket", socket => {
      socket.once("connect", () => { stage = "tls"; });
      socket.once("secureConnect", () => { stage = "http"; });
    });
    req.on("error", (e: NodeJS.ErrnoException) => {
      finish(signal.aborted ? "Таймаут HTTPS" : e.code || "Ошибка HTTPS");
    });
  });
}

export async function probeProRelays(target: NodeTarget, probe = probeRelay): Promise<ProRelayResult[] | undefined> {
  if (target.tier !== "pro" || (target.kind !== "worker" && target.kind !== "mirror")) return;
  // A registration alone cannot be identified as Pro by /api/check/ping.
  const exitIp = target.kind === "mirror" ? target.peer?.ip : target.ip;
  const known = catalog.pro?.workers.some(w => w.ip === exitIp);
  const pools = target.pools.length ? target.pools : ["default"];
  return Promise.all(pools.map(async (pool): Promise<ProRelayResult> => {
    const host = catalog.meta.proxy_checks?.[pool];
    if (!host || !known) {
      return { pool, host: host ?? null, ok: null, stage: "config", latencyMs: null,
        ...(target.kind === "mirror" ? { exitIp } : {}),
        error: "В каталоге нет Pro-воркера или маячка пула" };
    }
    const result = await probe(target.ip, pool, host, { expectedIp: exitIp });
    return target.kind === "mirror" ? { ...result, exitIp } : result;
  }));
}

export function formatProRelay(result: ProRelayResult): string {
  const timing = result.latencyMs === null ? "" : " · " + result.latencyMs + " мс";
  const detail = result.ok ? "выход подтверждён" : result.stage.toUpperCase() + " · " + result.error;
  return result.pool + (result.exitIp ? " → " + result.exitIp : "") + " · " + detail + timing;
}
