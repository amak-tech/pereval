import { availablePoints, pointLabel, pinnedResults, planRound, readLimits, type MonitorPoint, type QuotaReport } from "./blockwatch-plan";
import { HISTORY_MS, blockwatchDue, saveBlockwatchHistory, withBlockwatchLock } from "./blockwatch-history";
import { withProbeWindow } from "@/lib/probe-window";
import { formatProRelay, matchesRelay, probeRelay, probeProRelays, type ProRelayResult } from "./pro-relay";
import { nodeAdminAlertsEnabled, nodeInventory, probeTcpDirect, tiers, type NodeTarget, type Registration, type Tier } from "./node-targets";
import { catalog } from "@/lib/catalog";
import { db, schema } from "@/lib/db/client";
import { env } from "@/lib/env";
import { enqueueAdminMail } from "@/lib/mail";
import { adminAlertMail } from "@/lib/mail-templates";
import { getSetting, setSetting } from "@/lib/settings";
import { getNodeWatchStatus, type NodeWatchReport } from "@/jobs/nodewatch";

// Compare CP reachability with Russian Globalping results. A traffic imbalance
// is a separate, indirect signal when the external probes are inconclusive.
export const BLOCKWATCH_STATUS_KEY = "blockwatch:status";
const STATE_KEY_PREFIX = "blockwatch:state:";

export const GLOBALPING_API_BASE = "https://api.globalping.io/v1";
export const DEFAULT_RU_PROBE_LIMIT = 3;

export const SKEW_MIN_BASELINE = 20;
export const SKEW_RATIO_THRESHOLD = 0.5;
export const NODEWATCH_MAX_AGE_MS = 10 * 60_000;

export type BlockNodeKind = NodeTarget["kind"];
export type BlockStatus = "ok" | "blocked" | "degraded" | "skewed" | "down" | "unknown";

export type BlockWatchTarget = NodeTarget;
export type ProbeMethod = "HTTPS/443" | "TCP/443" | "ICMP";

export function probeMethod(t: Pick<NodeTarget, "tier" | "probeTcp443">): ProbeMethod {
  if (!t.probeTcp443) return "ICMP";
  return t.tier === "dedicated" ? "TCP/443" : "HTTPS/443";
}

export type RuProbeNodeResult = {
  asn?: number;
  stage?: Outcome["stage"];
  answer?: "A" | "REFUSED";
  node: string;
  city: string;
  ok: boolean | null;
  latencyMs: number | null;
  error: string | null;
};

export type RuProbeSummary = {
  first?: RuProbeSummary;
  requestId: string | null;
  ok: number;
  responded: number;
  total: number;
  nodes: RuProbeNodeResult[];
  error: string | null;
};

export type TrafficSkewInfo = {
  pool: string;
  onlineUsers5m: number;
  baseline: number;
  ratio: number;
  skewed: boolean;
};

type PublicProbe = { host: string; closed?: boolean; error?: string };

export type BlockWatchEntry = {
  unavailable?: MonitorPoint[];
  ip: string;
  name: string;
  tier: Tier;
  kind: BlockNodeKind;
  pools: string[];
  probeTcp443: boolean;
  cpReachable: boolean;
  proHttps?: ProRelayResult[];
  dedicatedHttps?: ProRelayResult;
  publicProbe?: PublicProbe;
  dns?: DnsProbes;
  ruProbe: RuProbeSummary | null;
  method?: ProbeMethod;
  control?: RuProbeSummary | null;
  trafficSkew: TrafficSkewInfo | null;
  status: BlockStatus;
  reason: string;
  consecutiveBad: number;
  checkedAt: string;
  alertedAt: string | null;
};

export type BlockWatchReport = {
  quota?: QuotaReport;
  checkedAt: string;
  ruNodes: string[];
  nodes: BlockWatchEntry[];
};

export type NodeBlockState = {
  pending?: Record<string, { at: number; count: number }>;
  consecutiveBad: number;
  lastAlertedAt: string | null;
  lastStatus: BlockStatus;
};

type GlobalpingCreateResponse = {
  id?: string;
  probesCount?: number;
  error?: { type?: string; message?: string };
};

export type GlobalpingMeasurementResult = {
  probe?: {
    city?: string;
    country?: string;
    network?: string;
    asn?: number;
  };
  result?: {
    status?: string;
    statusCode?: number;
    resolver?: string;
    answers?: { name?: string; type?: string; class?: string; value?: string }[];
    failureSource?: string | null;
    rawBody?: string;
    resolvedAddress?: string;
    tls?: { authorized?: boolean } | null;
    stats?: { total?: number; rcv?: number; avg?: number | null };
    rawOutput?: string;
    timings?: {
      total?: number | null;
      tcp?: number | null;
      tls?: number | null;
      firstByte?: number | null;
    };
  };
};

export type GlobalpingMeasurementResponse = {
  id?: string;
  status?: string;
  results?: GlobalpingMeasurementResult[];
  error?: { type?: string; message?: string };
};

export type RuProbeOptions = {
  /** Ограничить разовую проверку известной сетью в РФ. */
  asn?: number;
  fetcher?: typeof fetch;
  sleep?: (ms: number) => Promise<void>;
  /** Количество российских проб Globalping на одну цель (по умолчанию 3). */
  probeLimit?: number;
  /** Паузы поллинга результатов Globalping (мс). */
  pollDelaysMs?: number[];
  /** Пауза перед контрольной перепроверкой при 0/N (мс). */
  recheckDelayMs?: number;
  /** Опциональный API-токен Globalping (увеличивает лимит с 250 до 500 проб/ч). */
  token?: string;
  deadline?: number;
  points?: readonly MonitorPoint[];
  quota?: ReturnType<typeof planRound>["quota"];
  skip?: boolean;
};

const defaultSleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

// ---------------------------------------------------------------- сбор целей

export function collectBlockWatchTargets(nodes: Registration[] = []): BlockWatchTarget[] {
  return nodeInventory(nodes).filter((row) => row.monitor).map((row) => row.target);
}

// ---------------------------------------------------------------- Globalping API

type ProbeResult = NonNullable<GlobalpingMeasurementResult["result"]>;
type Outcome = { answer?: "A" | "REFUSED"; ok: boolean | null; error: string | null; stage?: "network" | "tls" | "http" | "dns" | "probe" };
const success = { ok: true, error: null };
const unknown = (error: string): Outcome => ({ ok: null, stage: "probe", error });
const failed = (stage: Outcome["stage"], error: string): Outcome => ({ ok: false, stage, error });

function failure(result?: ProbeResult): Outcome {
  if (result?.status !== "failed" || result.failureSource === "internal") return unknown("Нет результата пробы");
  const detail = result.rawOutput ?? "";
  if (/certificate|ssl|tls/i.test(detail)) return failed("tls", "Ошибка TLS");
  if (/first response byte|http response/i.test(detail)) return failed("http", "Нет ответа HTTP");
  if (/timed? out|timeout|no reply|unreachable|connection refused|connection reset|ECONNRESET|socket hang up/i.test(detail))
    return failed("network", detail.split(/\r?\n/)[0]!.slice(0, 140));
  return unknown("Источник ошибки не определён");
}

function point(probe: GlobalpingMeasurementResult["probe"]) {
  const city = probe?.city?.trim() || probe?.country || "RU";
  const label = [probe?.network?.trim(), probe?.asn ? "AS" + probe.asn : ""].filter(Boolean).join(" · ");
  return { city, node: label ? city + " (" + label + ")" : city, asn: probe?.asn };
}

function summarize(raw: GlobalpingMeasurementResponse, total: number, check: (r: ProbeResult) => Outcome): RuProbeSummary {
  const nodes = (raw.results ?? []).map(({ probe, result }) => {
    const outcome = result?.status === "finished" ? check(result) : failure(result);
    const time = result?.timings?.total;
    return { ...point(probe), ...outcome, latencyMs: typeof time === "number" ? Math.round(time) : null };
  });
  return {
    requestId: raw.id ?? null, nodes, total, error: null,
    ok: nodes.filter(n => n.ok).length, responded: nodes.filter(n => n.ok !== null).length,
  };
}

export function parseGlobalpingHttpResult(
  raw: GlobalpingMeasurementResponse | null | undefined, expectedTotal = DEFAULT_RU_PROBE_LIMIT,
  ip?: string, relay: boolean | "pro" | "dedicated" = false,
): RuProbeSummary {
  return summarize(raw ?? {}, expectedTotal, r => {
    if (r.resolvedAddress && ip && r.resolvedAddress !== ip) return failed("http", "Другой адрес назначения");
    if (r.tls?.authorized === false) return failed("tls", "Недоверенный сертификат");
    if (typeof r.statusCode !== "number") return unknown("Нет статуса HTTP");
    if (r.statusCode !== 200) return failed("http", "HTTP " + r.statusCode);
    if (!r.tls?.authorized || (ip && !r.resolvedAddress) || typeof r.rawBody !== "string")
      return unknown("Неполные данные HTTPS");
    if (!relay) return r.rawBody.trim() === "ok" ? success : failed("http", "Неожиданный ответ /healthz");
    if (ip && matchesRelay(r.rawBody, relay === true ? "free" : relay, ip)) return success;
    return failed("http", "Маячок не подтвердил выход через этот узел");
  });
}

export function parseDnsResult(raw: GlobalpingMeasurementResponse, total: number, target: BlockWatchTarget, name: string) {
  return summarize(raw, total, r => {
    if (r.resolver && r.resolver !== target.ip) return failed("dns", "Ответ другого резолвера");
    if (!r.resolver || typeof r.statusCode !== "number" || !Array.isArray(r.answers))
      return unknown("Не подтверждён резолвер или отсутствуют данные DNS");
    // A public measurement has no personal key. REFUSED only tests the Pro access gate.
    if (target.tier === "pro" && r.statusCode === 5 && !r.answers.length) return { ...success, answer: "REFUSED" };
    if (r.statusCode !== 0) return failed("dns", "DNS RCODE " + r.statusCode);
    const record = r.answers[0];
    if (r.answers.length === 1 && record?.type === "A" && record.class === "IN" &&
      record.name?.toLowerCase().replace(/\.$/, "") === name && record.value === target.ip) return { ...success, answer: "A" };
    return failed("dns", "Неожиданный DNS-ответ на " + name);
  });
}

async function probeDns(target: BlockWatchTarget, base: RuProbeSummary, opts: RuProbeOptions) {
  if (target.kind !== "dns" || (!base.requestId && base.error?.includes("429"))) return;
  const name = catalog.meta.check_domain || "check.pereval.top";
  const measure = (protocol: "UDP" | "TCP") => runGlobalping({
    type: "dns", target: name, locations: base.requestId || ruLocations(opts),
    measurementOptions: { protocol, resolver: target.ip, query: { type: "A" } },
  }, (raw, total) => parseDnsResult(raw, total, target, name), opts);
  const [udp, tcp] = await Promise.all([measure("UDP"), measure("TCP")]);
  return { "UDP/53": udp, "TCP/53": tcp };
}

function ruLocations(opts: RuProbeOptions) {
  if (opts.points) return opts.points.map(({ asn, city }) => ({ country: "RU", asn, city, limit: 1 }));
  return [{ country: "RU", limit: Math.max(1, opts.probeLimit ?? DEFAULT_RU_PROBE_LIMIT), asn: opts.asn }];
}

export function probeHttpsFromRussia(
  ip: string, host: string, opts: RuProbeOptions = {}, relay: boolean | "pro" | "dedicated" = false, reuse?: string, country: "RU" | "DE" = "RU",
): Promise<RuProbeSummary> {
  return runGlobalping({
    type: "http", target: ip, locations: reuse || (country === "DE" ? [{ country, limit: 1 }] : ruLocations(opts)),
    measurementOptions: {
      protocol: "HTTPS", port: 443,
      request: { host, path: relay ? "/ping" : "/healthz", method: "GET" },
    },
  }, (raw, total) => {
    if (typeof relay !== "string") return parseGlobalpingHttpResult(raw, total, ip, relay);
    const results = raw.results?.filter(({ probe }) => probe?.country === country &&
      (country !== "RU" || !opts.asn || probe.asn === opts.asn));
    return parseGlobalpingHttpResult({ ...raw, results }, total, ip, relay);
  }, opts);
}

export function parsePingResult(raw: GlobalpingMeasurementResponse, expected: number): RuProbeSummary {
  const nodes = (raw.results ?? []).map(({ probe, result }): RuProbeNodeResult => {
    const stats = result?.stats;
    // A completed ping with 100% packet loss is still marked "finished".
    const ok = result?.status === "finished" && stats?.total && typeof stats.rcv === "number"
      ? stats.rcv > 0
      : result?.status === "failed" && result.failureSource !== "internal" && /timed? out|timeout|no reply|unreachable|connection refused/i.test(result.rawOutput ?? "")
        ? false : null;
    return {
      ...point(probe), ok,
      latencyMs: ok && typeof stats?.avg === "number" ? Math.round(stats.avg) : null,
      error: ok === false ? "нет ответа" : null,
    };
  });
  return {
    requestId: raw.id ?? null, nodes, total: expected, error: null,
    ok: nodes.filter((n) => n.ok).length,
    responded: nodes.filter((n) => n.ok !== null).length,
  };
}

function ping(ip: string, protocol: "TCP" | "ICMP", country: "RU" | "DE", opts: RuProbeOptions, reuse?: string) {
  return runGlobalping({
    type: "ping", target: ip,
    locations: reuse || (country === "DE" ? [{ country, limit: 1 }] : ruLocations(opts)),
    measurementOptions: protocol === "TCP" ? { protocol, port: 443, packets: 2 } : { protocol, packets: 2 },
  }, parsePingResult, opts);
}

export async function probeFromRussia(target: BlockWatchTarget, opts: RuProbeOptions) {
  const method = probeMethod(target);
  // Worker-local /healthz can serve a self-signed certificate. Verify the relay via the CP beacon.
  const relayHost = target.kind === "worker" && target.tier === "free"
    ? catalog.meta.proxy_checks?.[target.pools[0] ?? "default"] : undefined;
  const measure = (reuse?: string) => method === "HTTPS/443"
    ? probeHttpsFromRussia(target.ip, relayHost || target.probeHost, opts, !!relayHost, reuse)
    : ping(target.ip, method === "TCP/443" ? "TCP" : "ICMP", "RU", opts, reuse);
  let ruProbe = await measure();
  let control: RuProbeSummary | null = null;
  if (ruProbe.responded && !ruProbe.ok && opts.quota && !opts.quota.reserveRetry(ruProbe.total + Number(method === "ICMP"))) {
    ruProbe.error = "Недостаточно квоты для подтверждения сбоя";
  } else if (ruProbe.responded && !ruProbe.ok) {
    const first = ruProbe;
    await (opts.sleep ?? defaultSleep)(opts.recheckDelayMs ?? 3_000);
    // An IP may drop ICMP everywhere. Require a positive control before
    // attributing a repeated loss to the path from Russia.
    [ruProbe, control] = await Promise.all([
      measure(ruProbe.requestId ?? undefined), method === "ICMP" ? ping(target.ip, "ICMP", "DE", opts) : null,
    ]);
    ruProbe.first = first;
  }
  const dns = await probeDns(target, ruProbe, opts);
  return { method, ruProbe, control, dns };
}

type ExternalMeasurement = Awaited<ReturnType<typeof probeFromRussia>> & { publicProbe?: PublicProbe; dedicatedHttps?: ProRelayResult };

export async function probeWindowFromRussia(target: BlockWatchTarget, opts: RuProbeOptions, nodeId?: string): Promise<ExternalMeasurement> {
  const dedicated = target.tier === "dedicated";
  const tier = dedicated ? "dedicated" : "pro";
  const host = dedicated ? "check-dedicated-watch-proxy." + new URL(env().PUBLIC_ORIGIN).hostname
    : "check-pro-proxy." + new URL(catalog.meta.origin).hostname;
  let publicProbe: PublicProbe = { host, error: "Нет регистрации узла" };
  if (nodeId) {
    try {
      const window = await withProbeWindow(nodeId, async deadline => {
        const options = { ...opts, deadline };
        // Dedicated has no permanent CP exception. Both paths use the same short-lived SNI.
        const [first, dedicatedHttps] = await Promise.all([
          probeHttpsFromRussia(target.ip, host, options, tier),
          dedicated ? probeRelay(target.ip, "Dedicated", host, { tier: "dedicated" }) : undefined,
        ]);
        let ruProbe = first;
        let control: RuProbeSummary | null = null;
        if (ruProbe.responded && !ruProbe.ok && opts.quota && !opts.quota.reserveRetry(ruProbe.total + 1)) {
          ruProbe.error = "Недостаточно квоты для подтверждения сбоя";
        } else if (ruProbe.responded && !ruProbe.ok) {
          await (opts.sleep ?? defaultSleep)(opts.recheckDelayMs ?? 3_000);
          [ruProbe, control] = await Promise.all([
            probeHttpsFromRussia(target.ip, host, options, tier, ruProbe.requestId ?? undefined),
            probeHttpsFromRussia(target.ip, host, options, tier, undefined, "DE"),
          ]);
          ruProbe.first = first;
        }
        return { ruProbe, control, dedicatedHttps };
      }, dedicated ? target.ip : undefined);
      publicProbe = { host, closed: window.closed, error: window.error };
      if (window.result) return { ...window.result, method: "HTTPS/443", publicProbe, dns: undefined };
    } catch (error) {
      console.error("[blockwatch] probe window", target.name, error);
      publicProbe.error = "Ошибка управления временной проверкой HTTPS";
    }
  }
  // Old/missing agent or another owner of this window. A transport probe alone cannot confirm recovery.
  return { ...await probeFromRussia(target, opts), publicProbe };
}

export async function runGlobalping(
  request: {
    type: "http" | "ping" | "dns";
    target: string;
    locations: string | { country: string; city?: string; asn?: number; limit: number }[];
    measurementOptions: Record<string, unknown>;
  },
  parse: (raw: GlobalpingMeasurementResponse, expected: number) => RuProbeSummary,
  opts: RuProbeOptions,
): Promise<RuProbeSummary> {
  const fetcher = opts.fetcher ?? fetch;
  const sleep = opts.sleep ?? defaultSleep;
  const points = typeof request.locations !== "string" && request.locations[0]?.country === "DE" ? undefined : opts.points;
  const probeLimit = typeof request.locations === "string" ? points?.length ?? opts.probeLimit ?? DEFAULT_RU_PROBE_LIMIT
    : request.locations.reduce((n, location) => n + location.limit, 0);
  const pollDelays = opts.pollDelaysMs ?? [1_500, 1_500, 2_000, 2_000, 2_000, 2_000, 2_000, 2_000, 2_000, 2_000];
  const token = (opts.token ?? process.env.GLOBALPING_TOKEN ?? "").trim();

  const headers: Record<string, string> = {
    Accept: "application/json",
    "User-Agent": "pereval-blockwatch/1.0",
  };
  if (token) headers.Authorization = `Bearer ${token}`;

  const remaining = () => opts.deadline === undefined ? Infinity : opts.deadline - Date.now();
  const timeout = () => AbortSignal.timeout(Math.max(1, Math.min(10_000, remaining())));
  let measurementId: string | null = null;
  let expectedCount = probeLimit;
  try {
    if (remaining() <= 0) throw new Error("Истекло время проверки HTTPS");
    if (opts.quota) {
      const q = opts.quota.report;
      if (q.throttled || q.requested + probeLimit > q.budget)
        return { requestId: null, ok: 0, responded: 0, total: probeLimit, nodes: [], error: "Недостаточно квоты Globalping" };
      q.requested += probeLimit;
    }
    const startRes = await fetcher(`${GLOBALPING_API_BASE}/measurements`, {
      method: "POST",
      signal: timeout(),
      headers: { ...headers, "Content-Type": "application/json" },
      cache: "no-store",
      body: JSON.stringify(request),
    });
    if (!startRes.ok) {
      if (startRes.status === 429 && opts.quota) opts.quota.report.throttled = true;
      let detail = `Globalping HTTP ${startRes.status}`;
      try {
        const errBody = (await startRes.json()) as GlobalpingCreateResponse;
        if (errBody?.error?.message) detail = `Globalping ${startRes.status}: ${errBody.error.message}`;
      } catch {
        // игнорируем не-JSON тело ошибки
      }
      return { requestId: null, ok: 0, responded: 0, total: probeLimit, nodes: [], error: detail };
    }
    const started = (await startRes.json()) as GlobalpingCreateResponse;
    if (!started.id) {
      return {
        requestId: null,
        ok: 0,
        responded: 0,
        total: probeLimit,
        nodes: [],
        error: started.error?.message || "Globalping не вернул id измерения",
      };
    }
    measurementId = started.id;
    if (!points && typeof started.probesCount === "number" && started.probesCount > 0) {
      expectedCount = started.probesCount;
    }
  } catch (err) {
    return {
      requestId: null,
      ok: 0,
      responded: 0,
      total: probeLimit,
      nodes: [],
      error: (err as Error)?.message || "Globalping request failed",
    };
  }

  let latest: RuProbeSummary = {
    requestId: measurementId,
    ok: 0,
    responded: 0,
    total: expectedCount,
    nodes: [],
    error: null,
  };

  for (const delay of pollDelays) {
    if (remaining() <= delay) break;
    if (delay > 0) await sleep(delay);
    if (remaining() <= 0) break;
    try {
      const pollRes = await fetcher(`${GLOBALPING_API_BASE}/measurements/${encodeURIComponent(measurementId)}`, {
        signal: timeout(),
        headers,
        cache: "no-store",
      });
      if (!pollRes.ok) {
        latest.error = "Globalping HTTP " + pollRes.status;
        if (pollRes.status === 429) {
          if (opts.quota) opts.quota.report.throttled = true;
          break;
        }
        continue;
      }
      const raw = (await pollRes.json()) as GlobalpingMeasurementResponse;
      latest = points ? pinnedResults(raw, points, parse) : parse(raw, expectedCount);
      latest.requestId ??= measurementId;
      if (raw.status && raw.status !== "in-progress") break;
      if (latest.responded >= latest.total && latest.total > 0) break;
    } catch {
      // попробуем ещё раз на следующей итерации
    }
  }

  return latest;
}

// ---------------------------------------------------------------- анализ перекоса трафика

export type WorkerTrafficSample = {
  ip: string;
  tier: Tier;
  pools: string[];
  weight: number;
  reachable: boolean;
  onlineUsers5m: number | null;
};

/**
 * Вычисляет перекос трафика внутри пулов: сравнивает нормированную нагрузку
 * (online_users_5m / weight) каждого воркера со средним по верхней половине здоровых
 * воркеров этого пула (устойчиво даже когда заблокированы 2 из 4 нод).
 */
export function detectPoolTrafficSkew(
  samples: WorkerTrafficSample[],
  minBaseline = SKEW_MIN_BASELINE,
  ratioThreshold = SKEW_RATIO_THRESHOLD,
): Map<string, TrafficSkewInfo> {
  const byPool = new Map<string, WorkerTrafficSample[]>();
  for (const s of samples) {
    if (!s.reachable || s.onlineUsers5m === null) continue;
    for (const pool of s.pools) {
      const key = `${s.tier}:${pool}`;
      const list = byPool.get(key) ?? [];
      list.push(s);
      byPool.set(key, list);
    }
  }

  const worstByIp = new Map<string, TrafficSkewInfo>();
  for (const [poolKey, list] of byPool.entries()) {
    if (list.length < 2) continue;
    const poolName = poolKey.split(":", 2)[1] ?? poolKey;
    const weighted = list.map((s) => ({
      sample: s,
      rate: (s.onlineUsers5m ?? 0) / Math.max(1, s.weight),
    }));
    const sortedRates = weighted.map((x) => x.rate).sort((a, b) => b - a);
    const topCount = Math.max(1, Math.ceil(sortedRates.length / 2));
    const baseline = sortedRates.slice(0, topCount).reduce((sum, v) => sum + v, 0) / topCount;
    if (baseline < minBaseline) continue;

    for (const { sample, rate } of weighted) {
      const ratio = rate / baseline;
      const info: TrafficSkewInfo = {
        pool: poolName,
        onlineUsers5m: sample.onlineUsers5m ?? 0,
        baseline: Math.round(baseline),
        ratio: Number(ratio.toFixed(2)),
        skewed: ratio < ratioThreshold,
      };
      const prev = worstByIp.get(sample.ip);
      if (!prev || info.ratio < prev.ratio) {
        worstByIp.set(sample.ip, info);
      }
    }
  }

  return worstByIp;
}

// ---------------------------------------------------------------- классификация и алерты

type DnsProbes = Record<"UDP/53" | "TCP/53", RuProbeSummary>;

export function classifyNodeBlockStatus(input: {
  dns?: DnsProbes;
  cpReachable: boolean;
  proHttps?: ProRelayResult[];
  dedicatedHttps?: ProRelayResult;
  publicProbe?: PublicProbe;
  probeTcp443: boolean;
  ruProbe: RuProbeSummary | null;
  method?: ProbeMethod;
  control?: RuProbeSummary | null;
  trafficSkew: TrafficSkewInfo | null;
}): { status: BlockStatus; reason: string } {
  if (!input.cpReachable) {
    return { status: "down", reason: "Нет соединения с управляющего сервера по TCP/443" };
  }
  if (input.dedicatedHttps?.ok === false)
    return { status: "degraded", reason: "Ошибка HTTPS через Dedicated с CP · " + input.dedicatedHttps.error };
  const failures = input.proHttps?.filter(r => r.ok === false);
  if (failures?.length) {
    return { status: "degraded", reason: "Ошибка HTTPS через Pro с CP · " + failures.map(r => r.pool).join(", ") };
  }
  if (input.publicProbe?.error) return { status: "unknown", reason: input.publicProbe.error };
  const ru = input.ruProbe;
  const method = input.method ?? (input.probeTcp443 ? "HTTPS/443" : "ICMP");
  const dns = Object.entries(input.dns ?? {});
  const bad = dns.filter(([, probe]) => probe.responded > probe.ok);
  const serviceFailure = ru?.nodes.find(n => n.ok === false && (n.stage === "http" || n.stage === "tls"));
  if (bad.length || serviceFailure) {
    const details = bad.map(([name, p]) => name + " · " + p.ok + "/" + p.responded);
    if (serviceFailure) details.push(method + " · " + serviceFailure.error);
    return { status: "degraded", reason: "Ошибка проверки " + details.join(", ") };
  }
  if (dns.some(([, p]) => p.responded < p.total || !p.responded) && (!ru?.responded || ru.ok === ru.responded))
    return { status: "unknown", reason: "Неполные результаты DNS из РФ" };
  if (ru && ru.responded < ru.total && ru.responded && (ru.ok === ru.responded || !ru.ok))
    return { status: "unknown", reason: "Часть точек не вернула результат " + method };
  if (ru?.error && !ru.ok) return { status: "unknown", reason: ru.error };
  const noControl = (method === "ICMP" || !!input.publicProbe) && ru?.ok === 0 && !!ru.responded && !input.control?.ok;
  if (ru?.responded && !noControl) {
    const count = method + " · " + ru.ok + "/" + ru.responded;
    if (!ru.ok) {
      if (dns.length && !dns.some(([, p]) => p.ok))
        return { status: "degraded", reason: "Нет ответа HTTPS, результат DNS не подтверждён" };
      if (dns.some(([, p]) => p.ok)) return { status: "degraded", reason: "DNS отвечает, недоступен " + count };
      return { status: "blocked", reason: "Нет ответа из проверенных сетей · " + count };
    }
    if (ru.ok < ru.responded) return { status: "degraded", reason: "Доступна из части сетей РФ · " + count };
    if ((method === "ICMP" || input.proHttps) && input.trafficSkew?.skewed) {
      return { status: "skewed", reason: "IP отвечает из РФ · " + count + ". Перекос трафика в пуле " + input.trafficSkew.pool };
    }
    if (input.proHttps && (!input.proHttps.length || input.proHttps.some(r => r.ok === null)))
      return { status: "unknown", reason: "HTTPS через Pro с CP не подтверждён" };
    if (input.dedicatedHttps?.ok)
      return { status: "ok", reason: "HTTPS через Dedicated с CP подтверждён. Из РФ · " + count };
    return { status: "ok", reason: input.proHttps
      ? "HTTPS через Pro с CP подтверждён. Из РФ · " + count : "Доступна из РФ · " + count };
  }
  const reason = noControl ? "Контрольная проба " + method + " из Германии тоже не дала ответа"
    : ru?.error || "Нет результатов Globalping из РФ";
  const skew = input.trafficSkew;
  if (skew?.skewed) {
    return { status: "skewed", reason: reason + ". Перекос в пуле " + skew.pool + " (" + Math.round(skew.ratio * 100) + "% от базы)" };
  }
  return { status: "unknown", reason };
}

export function evaluateBlockAlertState(input: {
  alertsEnabled?: boolean;
  observations?: Record<string, RuProbeSummary>;
  status: BlockStatus;
  ruResponded: number;
  prev: NodeBlockState | null;
  now: Date;
  cooldownMinutes: number;
}): {
  shouldAlert: boolean;
  recovered: boolean;
  nextState: NodeBlockState;
} {
  const alertsEnabled = input.alertsEnabled ?? true;
  const prev = input.prev ?? { consecutiveBad: 0, lastAlertedAt: null, lastStatus: "ok" as BlockStatus };

  // Changing the selected cities cannot confirm recovery of a previously failed path.
  const pending = { ...prev.pending };
  let expired = false;
  for (const [key, record] of Object.entries(pending)) {
    if (+input.now - record.at >= HISTORY_MS) {
      expired = true;
      delete pending[key];
    }
  }
  let pointFailures = 0;
  for (const [method, summary] of Object.entries(input.observations ?? {})) {
    for (const point of summary.nodes) {
      if (!point.asn || point.ok === null) continue;
      const key = [method, point.asn, point.city].join("/");
      if (point.ok) delete pending[key];
      else if (input.status === "degraded" || input.status === "blocked") {
        const count = (pending[key]?.count ?? 0) + 1;
        pending[key] = { at: +input.now, count };
        pointFailures = Math.max(pointFailures, count);
      }
    }
  }
  if (input.status === "ok") {
    if (Object.keys(pending).length)
      return { shouldAlert: false, recovered: false, nextState: { ...prev, pending } };
    const recovered = alertsEnabled && !expired && Boolean(prev.lastAlertedAt);
    return {
      shouldAlert: false,
      recovered,
      nextState: { consecutiveBad: 0, lastAlertedAt: null, lastStatus: "ok" },
    };
  }

  if (input.status === "unknown") {
    // Не сбрасываем и не наращиваем счётчик, чтобы сбой Globalping не ломал состояние
    return {
      shouldAlert: false,
      recovered: false,
      nextState: prev.pending ? { ...prev, pending } : prev,
    };
  }

  const consecutiveBad = pointFailures || (prev.consecutiveBad + 1);
  // Подтверждённая полная блокировка (>= 2 RU-узлов дали 0/N) — алертим сразу;
  // частичная деградация, перекос трафика или падение с CP — после 2 подряд проверок.
  const thresholdReached =
    (input.status === "blocked" && input.ruResponded >= 2) || consecutiveBad >= 2;

  const prevTs = prev.lastAlertedAt ? Date.parse(prev.lastAlertedAt) : NaN;
  const cooldownMs = Math.max(1, input.cooldownMinutes) * 60_000;
  const cooldownExpired = !Number.isFinite(prevTs) || input.now.getTime() - prevTs >= cooldownMs;

  if (alertsEnabled && thresholdReached && cooldownExpired) {
    return {
      shouldAlert: true,
      recovered: false,
      nextState: {
        consecutiveBad,
        pending,
        lastAlertedAt: input.now.toISOString(),
        lastStatus: input.status,
      },
    };
  }

  return {
    shouldAlert: false,
    recovered: false,
    nextState: {
      consecutiveBad,
      pending,
      lastAlertedAt: prev.lastAlertedAt,
      lastStatus: input.status,
    },
  };
}

// ---------------------------------------------------------------- форматирование

export function formatRuNodesShort(ru: RuProbeSummary | null): string {
  if (!ru) return "—";
  if (ru.error && ru.responded === 0) return `ошибка (${ru.error})`;
  if (ru.nodes.length === 0) return `${ru.ok}/${ru.responded}`;
  const parts = ru.nodes.map((n) => {
    const label = n.asn ? n.node : n.city || n.node.split(".")[0];
    if (n.ok === true) return `${label}:${n.answer ? n.answer + "/" : ""}${n.latencyMs !== null ? `${n.latencyMs}ms` : "ok"}`;
    if (n.ok === false) return `${label}:fail`;
    return `${label}:?`;
  });
  return `${ru.ok}/${ru.responded} (${parts.join(", ")})`;
}

export function formatBlockWatchLine(e: BlockWatchEntry): string {
  const statusTag =
    e.status === "ok"
      ? "OK      "
      : e.status === "blocked"
        ? "BLOCKED "
        : e.status === "degraded"
          ? "DEGRADED"
          : e.status === "skewed"
            ? "SKEWED  "
            : e.status === "down"
              ? "DOWN    "
              : "UNKNOWN ";
  const proStr = (e.dedicatedHttps ? [e.dedicatedHttps] : e.proHttps)?.map(r => " CP-HTTPS=[" + formatProRelay(r) + "]").join("") ?? "";
  const windowStr = e.publicProbe ? " RU-HTTPS=[" + (e.publicProbe.error || e.publicProbe.host + " · закрыто") + "]" : "";
  const ruStr = `RU=${e.method ?? probeMethod(e)} ${formatRuNodesShort(e.ruProbe)}`;
  const dnsStr = Object.entries(e.dns ?? {}).map(([key, p]) => " " + key + "=" + formatRuNodesShort(p)).join("");
  const skewStr = e.trafficSkew
    ? ` skew=${e.trafficSkew.onlineUsers5m}/${e.trafficSkew.baseline}(${Math.round(e.trafficSkew.ratio * 100)}%)`
    : "";
  return `[${statusTag}] ${e.name.padEnd(22)} ${e.ip.padEnd(16)} (${e.tier}/${e.pools.join(",")})  cp=${e.cpReachable ? "up" : "down"}${proStr}${windowStr}  ${ruStr}${dnsStr}${skewStr}`;
}

// ---------------------------------------------------------------- хранение и основной прогон

export async function getBlockWatchStatus(): Promise<BlockWatchReport | null> {
  return getSetting<BlockWatchReport>(BLOCKWATCH_STATUS_KEY);
}

function getFreshNodeWatchMap(report: NodeWatchReport | null, now: Date): Map<string, { reachable: boolean; onlineUsers5m: number | null }> {
  const map = new Map<string, { reachable: boolean; onlineUsers5m: number | null }>();
  if (!report?.checkedAt) return map;
  const age = now.getTime() - Date.parse(report.checkedAt);
  if (!Number.isFinite(age) || age > NODEWATCH_MAX_AGE_MS) return map;
  for (const n of report.nodes ?? []) {
    map.set(n.ip, { reachable: n.reachable, onlineUsers5m: n.onlineUsers5m });
  }
  return map;
}

// The Pro CP path does not depend on the public window.
async function measureTarget(target: BlockWatchTarget, opts: RuProbeOptions, registrations: (Registration & { id: string })[]) {
  const worker = catalog.pro?.workers.find(w => w.ip === target.ip);
  const registration = target.tier === "dedicated"
    ? registrations.find(n => n.kind === "dedicated" && n.enabled && n.ip === target.ip)
    : worker && registrations.find(n => n.kind === "pro_worker" && n.enabled &&
    (n.ip ? n.ip === target.ip : n.name === worker.name));
  const skipped: ExternalMeasurement = {
    method: target.tier === "dedicated" || target.kind === "worker" ? "HTTPS/443" : probeMethod(target),
    dns: undefined, control: null, ruProbe: { requestId: null, total: opts.points?.length ?? 0,
      responded: 0, ok: 0, error: opts.points?.length ? "Пропуск из-за квоты Globalping" : "Нет доступных точек Globalping", nodes: [] },
  };
  const external: Promise<ExternalMeasurement> = opts.skip || opts.quota?.report.throttled ? Promise.resolve(skipped)
    : target.tier === "dedicated" || (target.tier === "pro" && target.kind === "worker")
    ? probeWindowFromRussia(target, opts, registration?.id) : probeFromRussia(target, opts);
  const [tcp, proHttps, ru] = await Promise.all([
    probeTcpDirect(target.ip), probeProRelays(target), external,
  ]);
  // A concurrent TLS or HTTP exchange also proves that the TCP connection was established.
  const relays = ru.dedicatedHttps ? [ru.dedicatedHttps] : proHttps;
  const cpReachable = tcp || !!relays?.some(r => r.stage !== "tcp" && r.stage !== "config");
  return { cpReachable, proHttps, ...ru };
}

export function checkNodesBlocking(now = new Date(), opts: RuProbeOptions = {}) {
  return withBlockwatchLock(() => runBlockwatch(now, opts));
}

export async function scheduledBlockwatch(now = new Date()) {
  return withBlockwatchLock(async () => {
    if (await blockwatchDue(now)) return runBlockwatch(now);
  });
}

async function runBlockwatch(
  now: Date = new Date(),
  opts: RuProbeOptions = {},
): Promise<{
  checked: number;
  blocked: number;
  degraded: number;
  skewed: number;
  down: number;
  unknown: number;
  alerted: string[];
  recovered: string[];
}> {
  const cooldownMinutes = env().BLOCK_ALERT_COOLDOWN_MINUTES;
  const probeOpts: RuProbeOptions = {
    ...opts,
    token: opts.token ?? env().GLOBALPING_TOKEN,
  };

  const [dbNodes, nodewatch, limits, available] = await Promise.all([
    db().select().from(schema.nodes),
    getNodeWatchStatus().catch(() => null),
    readLimits(GLOBALPING_API_BASE, probeOpts),
    availablePoints(GLOBALPING_API_BASE, probeOpts),
  ]);

  const targets = collectBlockWatchTargets(dbNodes);
  const nwMap = getFreshNodeWatchMap(nodewatch, now);
  const plan = planRound(targets, now, limits, available);
  const measurements = await Promise.all(targets.map(async t => {
    const options = { ...probeOpts, ...plan.options(t) };
    const result = await measureTarget(t, options, dbNodes);
    // Keep an explicit gap for every scheduled location even on a failed API call.
    for (const summary of [result.ruProbe, result.ruProbe.first, ...Object.values(result.dns ?? {})]) {
      if (summary && !summary.nodes.length) {
        summary.nodes = options.points.map(p => ({ node: pointLabel(p), city: p.city, asn: p.asn, ok: null,
          latencyMs: null, error: summary.error || "Нет результата", stage: "probe" }));
      }
    }
    if (options.points.length === 1) result.ruProbe.total = 2;
    return { ...result, unavailable: options.unavailable };
  }));

  // 2. Считаем пассивный перекос трафика по пулам (из свежего nodewatch)
  const workerSamples: WorkerTrafficSample[] = [];
  for (let i = 0; i < targets.length; i++) {
    const t = targets[i]!;
    if (t.kind !== "worker" || !t.pools.length) continue;
    const cached = nwMap.get(t.ip);
    workerSamples.push({
      ip: t.ip,
      tier: t.tier,
      pools: t.pools,
      weight: t.weight,
      reachable: cached ? cached.reachable : measurements[i]!.cpReachable,
      onlineUsers5m: cached?.onlineUsers5m ?? null,
    });
  }
  const skewMap = detectPoolTrafficSkew(workerSamples);

  const ruNodeSet = new Set<string>();
  for (const { ruProbe } of measurements) {
    for (const n of ruProbe?.nodes ?? []) ruNodeSet.add(n.node);
  }
  const ruNodes = [...ruNodeSet].sort();

  const checkedAt = now.toISOString();
  const entries: BlockWatchEntry[] = [];
  const toAlert: BlockWatchEntry[] = [];
  const recoveredEntries: BlockWatchEntry[] = [];

  for (let i = 0; i < targets.length; i++) {
    const t = targets[i]!;
    const trafficSkew = t.kind === "worker" ? skewMap.get(t.ip) ?? null : null;
    const { cpReachable, proHttps, dedicatedHttps, ruProbe, method, control, dns, publicProbe } = measurements[i]!;

    const { status, reason } = classifyNodeBlockStatus({
      cpReachable,
      probeTcp443: t.probeTcp443,
      ruProbe, method, control, dns, proHttps, dedicatedHttps, publicProbe,
      trafficSkew,
    });

    const stateKey = STATE_KEY_PREFIX + (t.tier === "dedicated" ? "dedicated:" : "") + t.ip;
    const prevState = await getSetting<NodeBlockState>(stateKey);
    const decision = evaluateBlockAlertState({
      status,
      ruResponded: ruProbe?.responded ?? 0,
      observations: { [method]: ruProbe, ...dns },
      prev: prevState,
      alertsEnabled: nodeAdminAlertsEnabled(t.tier),
      now,
      cooldownMinutes,
    });

    await setSetting(stateKey, decision.nextState);

    const entry: BlockWatchEntry = {
      unavailable: measurements[i]!.unavailable,
      ip: t.ip,
      name: t.name,
      tier: t.tier,
      kind: t.kind,
      pools: t.pools,
      probeTcp443: t.probeTcp443,
      cpReachable,
      ruProbe, method, control, dns, proHttps, dedicatedHttps, publicProbe,
      trafficSkew,
      status,
      reason,
      consecutiveBad: decision.nextState.consecutiveBad,
      checkedAt,
      alertedAt: decision.nextState.lastAlertedAt,
    };
    entries.push(entry);

    if (decision.shouldAlert) toAlert.push(entry);
    if (decision.recovered) recoveredEntries.push(entry);
  }

  // 4. Отправляем сводный алерт по новым проблемным нодам
  if (toAlert.length > 0) {
    const names = toAlert.map((e) => `${e.name} (${e.ip})`).join(", ");
    const lines = [
      `Обнаружены проблемы при проверке нод (${checkedAt}):`,
      ``,
      ...toAlert.flatMap((e) => [
        `• ${e.name} (${e.ip}) — [${e.status.toUpperCase()}]`,
        `  Кластер: ${tiers[e.tier]} · роль: ${e.kind} · пулы: ${e.pools.join(", ")}`,
        `  Причина: ${e.reason}`,
        ...(e.dedicatedHttps ? ["  HTTPS с CP · " + formatProRelay(e.dedicatedHttps)] : []),
        ...(e.proHttps ?? []).map(r => "  HTTPS через Pro с CP · " + formatProRelay(r)),
        `  Пробы из РФ (${e.method}): ${formatRuNodesShort(e.ruProbe)}`,
        ...Object.entries(e.dns ?? {}).map(([method, p]) => "  " + method + " " + formatRuNodesShort(p)),
        ...[...e.ruProbe?.nodes ?? [], ...Object.values(e.dns ?? {}).flatMap(p => p.nodes)]
          .filter(n => n.ok === false).map(n => "  " + n.node + " · " + n.error),
        e.control ? `  Контроль ${e.method} из Германии: ${formatRuNodesShort(e.control)}` : "",
        e.trafficSkew ? `  Трафик пула ${e.trafficSkew.pool}: ${e.trafficSkew.onlineUsers5m} клиентов против базы ${e.trafficSkew.baseline} (${Math.round(e.trafficSkew.ratio * 100)}%)` : "",
        ``,
      ]).filter((l, idx, arr) => l !== "" || (idx > 0 && arr[idx - 1] !== "")),
      "Перепроверить тем же методом можно на /admin/infra. Для Pro и Dedicated отдельно указаны проверки с CP и из РФ.",
      ``,
      `Повторное уведомление по этим нодам не будет отправляться в течение ${cooldownMinutes} мин (или до восстановления).`,
    ];
    const mail = adminAlertMail(`Ошибки проверки нод: ${names}`, lines.join("\n"));
    await enqueueAdminMail(mail.subject, mail.text, mail.html);
  }

  // 5. Уведомление о восстановлении (только если ранее уходил алерт)
  if (recoveredEntries.length > 0) {
    const names = recoveredEntries.map((e) => `${e.name} (${e.ip})`).join(", ");
    const lines = [
      `Проверки нод снова проходят (${checkedAt}):`,
      ``,
      ...recoveredEntries.map((e) => `• ${e.name} (${e.ip}) — ${e.reason}`),
    ];
    const mail = adminAlertMail(`Проверки нод восстановились: ${names}`, lines.join("\n"));
    await enqueueAdminMail(mail.subject.replace("⚠️ ", "✅ "), mail.text, mail.html);
  }

  const report: BlockWatchReport = {
    quota: plan.quota.report,
    checkedAt,
    ruNodes,
    nodes: entries,
  };
  await saveBlockwatchHistory(report);
  await setSetting(BLOCKWATCH_STATUS_KEY, report);

  return {
    checked: entries.length,
    blocked: entries.filter((e) => e.status === "blocked").length,
    degraded: entries.filter((e) => e.status === "degraded").length,
    skewed: entries.filter((e) => e.status === "skewed").length,
    down: entries.filter((e) => e.status === "down").length,
    unknown: entries.filter((e) => e.status === "unknown").length,
    alerted: toAlert.map((e) => e.name),
    recovered: recoveredEntries.map((e) => e.name),
  };
}

/**
 * Разовая проверка произвольных IP (например, кандидатов перед добавлением в конфигурацию кластера).
 * Для Pro и Dedicated требуется БД для управления окном. Итоговый отчёт не сохраняется.
 */
export async function probeAdhocIps(
  ips: string[],
  opts: RuProbeOptions = {},
  nodes?: (Registration & { id: string })[],
): Promise<BlockWatchEntry[]> {
  const checkedAt = new Date().toISOString();
  const probeHost = catalog.free.domain || "free.pereval.top";
  const cleanIps = [...new Set(ips.map((x) => x.trim()).filter(Boolean))];
  const staticTargets = collectBlockWatchTargets();
  const needsDb = cleanIps.some(ip => catalog.pro?.workers.some(w => w.ip === ip)
    || (process.env.DATABASE_URL && !staticTargets.some(t => t.ip === ip)));
  const registrations = nodes ?? (needsDb ? await db().select().from(schema.nodes) : []);
  const inventory = collectBlockWatchTargets(registrations);

  return Promise.all(
    cleanIps.map(async (ip) => {
      const known = inventory.find(t => t.ip === ip);
      const target: BlockWatchTarget = known ?? {
        ip, name: ip, tier: "free", kind: "worker", pools: ["adhoc"], weight: 1, probeTcp443: true, probeHost,
      };
      const result = await measureTarget(target, opts, registrations);
      const { status, reason } = classifyNodeBlockStatus({
        probeTcp443: target.probeTcp443, ...result, trafficSkew: null,
      });
      return {
        ...target, ...result,
        trafficSkew: null,
        status,
        reason,
        consecutiveBad: status === "ok" || status === "unknown" ? 0 : 1,
        checkedAt,
        alertedAt: null,
      };
    }),
  );
}
