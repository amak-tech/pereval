import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import { ServerGroups } from "@/app/admin/infra/ServerGroups";
import { agentStale } from "@/lib/admin";
import { catalog } from "@/lib/catalog";
import { withProbeWindow } from "@/lib/probe-window";
import { getSetting, setSetting } from "@/lib/settings";
import { nodeInventory, probeTcpDirect, type Registration } from "../node-targets";
import { checkNodesLoad, type NodeWatchReport } from "../nodewatch";
import {
  checkNodesBlocking, classifyNodeBlockStatus, collectBlockWatchTargets,
  probeAdhocIps, probeFromRussia, probeWindowFromRussia, formatBlockWatchLine, type BlockWatchReport,
} from "../blockwatch";

vi.mock("../blockwatch-history", () => ({ saveBlockwatchHistory: vi.fn(), withBlockwatchLock: (run: () => unknown) => run() }));
vi.mock("@/lib/probe-window", () => ({
  withProbeWindow: vi.fn(async (id: string, measure: (deadline: number) => Promise<unknown>) =>
    id === "no-ack" ? { error: "Нет подтверждения" } : { result: await measure(Date.now() + 55_000), closed: true }),
}));
vi.mock("next/navigation", () => ({ useRouter: () => ({}) }));
vi.mock("../node-targets", async (original) => ({
  ...(await original<typeof import("../node-targets")>()),
  probeTcpDirect: vi.fn(async () => true),
}));
vi.mock("../pro-relay", async (original) => {
  const relay = await original<typeof import("../pro-relay")>();
  return {
    ...relay,
    probeRelay: async (_ip: string, pool: string, host: string, opts: {tier: string}) =>
      ({ pool, host, ok: opts.tier === "dedicated", stage: "beacon", latencyMs: 42, error: null }),
    probeProRelays: (target: Parameters<typeof relay.probeProRelays>[0]) =>
      relay.probeProRelays(target, async (_ip, pool, host) =>
        ({ pool, host, ok: true, stage: "beacon", latencyMs: 42, error: null })),
  };
});
vi.mock("@/lib/settings", () => ({
  getSetting: vi.fn(async () => null),
  getIntSetting: async () => 100,
  setSetting: vi.fn(),
}));
vi.mock("@/lib/db/client", async (original) => ({
  ...(await original<typeof import("@/lib/db/client")>()),
  db: () => ({ update: () => ({ set: () => ({ where: vi.fn() }) }),
    select: () => ({ from: async () => [dedicated,
    ...catalog.pro?.workers.map(w => ({ id: w.name, ip: w.ip, kind: "pro_worker", name: w.name, enabled: true })) ?? []] }) }),
}));

const now = new Date("2026-12-01T10:00:00Z");
const dedicated = {
  id: "n1", name: "test-dedicated", ip: "192.0.2.47", kind: "dedicated" as const, enabled: true,
  tenantUserId: "tenant", lastSeenAt: now, createdAt: now, lastHealth: { state: "applied", configVersion: 4 }, secretHash: "never-render-this",
};
const worker: Registration = { name: "test-pro", ip: "192.0.2.48", kind: "pro_worker", enabled: true };

function probes(received: number[], relayFailures = 0) {
  const requests: { type: string; target: string; locations: {country: string}[]; measurementOptions: unknown }[] = [];
  const fetcher: typeof fetch = async (url, init) => {
    if (String(url).endsWith("/probes")) return Response.json([]);
    if (String(url).endsWith("/limits")) return Response.json({rateLimit: {measurements: {create: {limit:250,remaining:250,reset:0}}}});
    if (init?.method === "POST") {
      const id = requests.push(JSON.parse(String(init.body)));
      return Response.json({ id: String(id), probesCount: 1 });
    }
    const i = Number(String(url).split("/").at(-1)) - 1;
    const request = requests[i]!;
    if (request.type === "http" && (request.target === dedicated.ip || catalog.pro?.workers.some(w => w.ip === request.target))) {
      const loc = typeof request.locations === "string" ? requests[0]!.locations[0] : request.locations[0];
      return Response.json({ status: "finished", results: [{
        probe: { city: "Test", ...loc },
        result: i < relayFailures ? { status: "failed", rawOutput: "connection timed out" } :
          { status: "finished", statusCode: 200, resolvedAddress: request.target, tls: { authorized: true },
            rawBody: JSON.stringify({ pereval: true, mode: "proxy", tier: request.target === dedicated.ip ? "dedicated" : "pro", nodeIp: request.target }) },
      }] });
    }
    return Response.json({ status: "finished", results: [{
      probe: { city: "Test", country: requests[i]!.locations[0]!.country },
      result: { status: "finished", statusCode: 200, stats: { total: 2, rcv: received[i] ?? 2, avg: 10 } },
    }] });
  };
  return { requests, opts: { fetcher, token: "", pollDelaysMs: [0], recheckDelayMs: 0 } };
}

describe("инфраструктура", () => {
  it("совмещает каталог и регистрацию, учитывает повторное использование адреса и отключение", () => {
    const rows = nodeInventory([
      { ...dedicated, enabled: false, name: "old" }, dedicated,
      { ...worker, enabled: false }, { ...dedicated, ip: "127.0.0.1" },
      { kind: "free_primary", ip: null, name: "primary", enabled: true },
    ]);
    const active = rows.filter((row) => row.monitor);
    expect(active.filter((r) => r.target.tier === "dedicated")).toHaveLength(1);
    expect(active.find((r) => r.target.ip === dedicated.ip)?.registrations).toHaveLength(2);
    expect(active.some((r) => r.target.ip === worker.ip)).toBe(false);
    expect(active.find((r) => r.target.ip === catalog.free.dns_ip)?.target.name).toBe("primary");
  });

  it("различает интервал cert-sync и обычный контакт агента", () => {
    const lastSeenAt = new Date(+now - 60 * 60_000);
    expect(agentStale({ enabled: true, kind: "free_primary", lastSeenAt }, now)).toBe(false);
    expect(agentStale({ enabled: true, kind: "pro_dns", lastSeenAt }, now)).toBe(true);
  });

  it.each([[0, "unknown"], [2, "blocked"]])("проверяет повторную потерю ICMP на Pro с контролем %i", async (rcv, status) => {
    const { opts, requests } = probes([0, 0, Number(rcv)]);
    const target = collectBlockWatchTargets([worker]).find((t) => t.ip === worker.ip)!;
    const result = await probeFromRussia(target, opts);
    expect(requests[0]?.locations[0]?.country).toBe("RU");
    expect(requests[1]?.locations).toBe("1");
    expect(requests[2]?.locations[0]?.country).toBe("DE");
    expect(requests.every((r) => r.type === "ping")).toBe(true);
    expect(requests[0]?.measurementOptions).toEqual({ protocol: "ICMP", packets: 2 });
    expect(classifyNodeBlockStatus({ ...result, cpReachable: true, probeTcp443: false, trafficSkew: null }).status).toBe(status);
  });

  it("не принимает сбой Globalping за блокировку или восстановление Pro", async () => {
    const target = collectBlockWatchTargets([worker]).find((t) => t.ip === worker.ip)!;
    const result = await probeFromRussia(target, { fetcher: async () => new Response(null, { status: 429 }) });
    const status = classifyNodeBlockStatus({ ...result, cpReachable: true, probeTcp443: false, trafficSkew: null });
    expect(status.status).toBe("unknown");
    expect(status.reason).toContain("429");
  });

  it("не теряет сигнал о перекосе трафика при успешном ICMP", async () => {
    const target = collectBlockWatchTargets([worker]).find((t) => t.ip === worker.ip)!;
    const result = await probeFromRussia(target, probes([2]).opts);
    const trafficSkew = { pool: "pool", onlineUsers5m: 2, baseline: 40, ratio: 0.05, skewed: true };
    expect(classifyNodeBlockStatus({ ...result, cpReachable: true, probeTcp443: false, trafficSkew }).status).toBe("skewed");
  });

  it("запускает HTTPS с CP для всех пулов Pro и через отдельный SNI в выбранной сети", async () => {
    const workers = collectBlockWatchTargets().filter(t => t.tier === "pro" && t.kind === "worker");
    const { opts, requests } = probes([]);
    const entries = await probeAdhocIps(workers.map(t => t.ip), { ...opts, asn: 12389 });
    expect(requests).toHaveLength(workers.length);
    for (const [i, entry] of entries.entries()) {
      expect(requests[i]).toMatchObject({ type: "http", target: entry.ip, locations: [{ country: "RU", asn: 12389 }],
        measurementOptions: { protocol: "HTTPS", port: 443, request: {
          host: "check-pro-proxy." + new URL(catalog.meta.origin).hostname, path: "/ping", method: "GET",
        } } });
      expect(entry.publicProbe?.closed).toBe(true);
      expect(entry.method).toBe("HTTPS/443");
      expect(entry.proHttps?.map(r => r.host)).toEqual(workers[i]!.pools.map(p => catalog.meta.proxy_checks?.[p]));
      expect(entry.status).toBe("ok");
      expect(formatBlockWatchLine(entry)).toContain("CP-HTTPS=");
    }
  });

  it("при отсутствии ACK не запускает HTTPS и не подтверждает восстановление по ICMP", async () => {
    const target = collectBlockWatchTargets([worker]).find(t => t.ip === worker.ip)!;
    const { opts, requests } = probes([2]);
    const ru = await probeWindowFromRussia(target, opts, "no-ack");
    expect(requests.map(r => r.type)).toEqual(["ping"]);
    expect(classifyNodeBlockStatus({ ...ru, cpReachable: true, probeTcp443: false, trafficSkew: null }).status).toBe("unknown");
  });

  it.each([[2, "blocked"], [3, "unknown"]])("при потере HTTPS из РФ сравнивает с контрольным HTTPS (%i)", async (failures, status) => {
    const target = collectBlockWatchTargets().find(t => t.tier === "pro" && t.kind === "worker");
    if (!target) return;
    const { opts, requests } = probes([], Number(failures));
    const ru = await probeWindowFromRussia(target, opts, "ready");
    expect(requests[1]?.locations).toBe("1");
    expect(requests[2]?.locations[0]?.country).toBe("DE");
    expect(requests.every(r => r.type === "http")).toBe(true);
    expect(classifyNodeBlockStatus({ ...ru, cpReachable: true, probeTcp443: false, trafficSkew: null }).status).toBe(status);
  });

  it("при отсутствии ACK Dedicated показывает только TCP и не подтверждает восстановление", async () => {
    const target = collectBlockWatchTargets([dedicated]).find(t => t.ip === dedicated.ip)!;
    const { opts, requests } = probes([]);
    const ru = await probeWindowFromRussia(target, opts, "no-ack");
    expect(requests.map(r => r.measurementOptions)).toEqual([{ protocol: "TCP", port: 443, packets: 2 }]);
    expect(ru.dedicatedHttps).toBeUndefined();
    expect(classifyNodeBlockStatus({ ...ru, cpReachable: true, probeTcp443: true, trafficSkew: null }).status).toBe("unknown");
  });

  it.each([[0, "ok"], [2, "blocked"], [3, "unknown"]])("проверяет Dedicated по ASN с контролем DE (%i)", async (failures, status) => {
    vi.stubEnv("DATABASE_URL", "postgres://mock");
    try {
      const { opts, requests } = probes([], Number(failures));
      const [entry] = await probeAdhocIps([dedicated.ip], { ...opts, asn: 12389 });
      expect(entry).toMatchObject({ tier: "dedicated", status, method: "HTTPS/443", publicProbe: { closed: true },
        dedicatedHttps: { ok: true, host: entry!.publicProbe!.host } });
      expect(requests[0]!.locations[0]).toMatchObject({ country: "RU", asn: 12389 });
      if (failures) {
        expect(requests[1]!.locations).toBe("1");
        expect(requests[2]!.locations[0]).toMatchObject({ country: "DE" });
      }
    } finally { vi.unstubAllEnvs(); }
  });

  it("проверяет одинаковый набор адресов с CP и из РФ и отображает оба отчёта", async () => {
    const { opts, requests } = probes([]);
    vi.mocked(probeTcpDirect).mockClear();
    await checkNodesLoad(now, async () => Response.json({ online_users_5m: 1, stream_5m: { sessions: 12, preread_timeout: 7 } }));
    const load = vi.mocked(setSetting).mock.calls.find(([key]) => key === "nodewatch:status")![1] as NodeWatchReport;
    expect(load.health?.some((h) => h.ip === catalog.free.dns_ip)).toBe(true);
    expect(load.health?.some((h) => h.ip === dedicated.ip)).toBe(true);
    expect(vi.mocked(probeTcpDirect).mock.calls.map(([ip]) => ip)).toEqual(load.health?.map((h) => h.ip));
    vi.mocked(getSetting).mockResolvedValueOnce(load);
    await checkNodesBlocking(now, opts);
    const block = vi.mocked(setSetting).mock.calls.find(([key]) => key === "blockwatch:status")![1] as BlockWatchReport;
    expect(block.quota?.requested).toBe(2 * requests.length);
    expect(block.quota?.requested).toBe(block.quota?.baseline);
    expect(requests.filter(r => r.type !== "dns").every(r => r.locations.length === 2)).toBe(true);
    expect(requests.filter(r => r.type !== "dns").map(r => r.target)).toEqual(load.health?.map(h => h.ip));
    for (const n of block.nodes) {
      if (n.tier === "pro" && n.kind === "worker") {
        expect(n.proHttps?.map(r => r.pool)).toEqual(n.pools);
      } else expect(n.proHttps).toBeUndefined();
    }
    const dns = requests.filter(r => r.type === "dns");
    for (const t of block.nodes.filter(n => n.kind === "dns")) {
      expect(dns.filter(r => r.target === catalog.meta.check_domain && String(r.locations) === t.ruProbe?.requestId)
        .map(r => r.measurementOptions)).toEqual(["UDP", "TCP"].map(protocol => ({ protocol, resolver: t.ip, query: { type: "A" } })));
    }
    expect(requests.find((r) => r.target === dedicated.ip)?.measurementOptions).toEqual({
      protocol: "HTTPS", port: 443, request: { host: expect.stringMatching(/^check-dedicated-watch-proxy\./), method: "GET", path: "/ping" },
    });
    const render = (time: Date) => renderToStaticMarkup(createElement(ServerGroups, { nodes: [dedicated], now: time, load, block }));
    const html = render(now);
    expect(html).toContain("/admin/infra/blockwatch");
    expect(html).toContain("HTTPS через Dedicated с CP");
    expect(html).toContain("Сервер подтвердил закрытие");
    if (catalog.pro?.workers.length) {
      expect(html).toContain("HTTPS через Pro с CP");
      expect(html).toContain("Воркер подтвердил закрытие");
      expect(html).toContain("выход подтверждён · 42 мс");
    }
    expect(html).toContain("test-dedicated");
    expect(html).toContain("UDP/53");
    expect(html).toContain("Пустое SNI около 5 с · 7");
    expect(html).toContain("Применена");
    expect(html).toContain("v4");
    expect(html).not.toContain(dedicated.secretHash);
    expect(html).not.toContain("Устарело");
    expect(render(new Date(+now + 45 * 60_000))).toContain("Устарело");
  });
  it("при пустой квоте не открывает маршруты и не принимает пропуск за блокировку", async () => {
    vi.mocked(withProbeWindow).mockClear();
    const fetcher = vi.fn(async (url: Parameters<typeof fetch>[0]) => String(url).endsWith("/limits")
      ? Response.json({rateLimit: {measurements: {create: {limit:250,remaining:0,reset:1400}}}})
      : Response.json([]));
    const result = await checkNodesBlocking(now, { fetcher });
    expect(result.checked).toBeGreaterThan(0);
    expect(result.unknown).toBe(result.checked);
    expect(result.alerted).toEqual([]);
    expect(fetcher).toHaveBeenCalledTimes(2);
    expect(withProbeWindow).not.toHaveBeenCalled();
    const block = vi.mocked(setSetting).mock.calls.filter(([key]) => key === "blockwatch:status").at(-1)![1] as BlockWatchReport;
    expect(block.quota).toMatchObject({budget:0,requested:0,skipped:result.checked});
    expect(block.nodes.every(n => n.ruProbe?.nodes.every(p => p.ok === null))).toBe(true);
  });
});
