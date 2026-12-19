import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import { ServerGroups } from "@/app/admin/infra/ServerGroups";
import { agentStale } from "@/lib/admin";
import { catalog } from "@/lib/catalog";
import { getSetting, setSetting } from "@/lib/settings";
import { nodeInventory, probeTcpDirect, type Registration } from "../node-targets";
import { checkNodesLoad, type NodeWatchReport } from "../nodewatch";
import {
  checkNodesBlocking, classifyNodeBlockStatus, collectBlockWatchTargets,
  probeFromRussia, type BlockWatchReport,
} from "../blockwatch";

vi.mock("next/navigation", () => ({ useRouter: () => ({}) }));
vi.mock("../node-targets", async (original) => ({
  ...(await original<typeof import("../node-targets")>()),
  probeTcpDirect: vi.fn(async () => true),
}));
vi.mock("@/lib/settings", () => ({
  getSetting: vi.fn(async () => null),
  getIntSetting: async () => 100,
  setSetting: vi.fn(),
}));
vi.mock("@/lib/db/client", async (original) => ({
  ...(await original<typeof import("@/lib/db/client")>()),
  db: () => ({ select: () => ({ from: async () => [dedicated] }) }),
}));

const now = new Date("2026-12-01T10:00:00Z");
const dedicated = {
  id: "n1", name: "test-dedicated", ip: "192.0.2.47", kind: "dedicated" as const, enabled: true,
  tenantUserId: "tenant", lastSeenAt: now, createdAt: now, lastHealth: { state: "applied", configVersion: 4 }, secretHash: "never-render-this",
};
const worker: Registration = { name: "test-pro", ip: "192.0.2.48", kind: "pro_worker", enabled: true };

function probes(received: number[]) {
  const requests: { type: string; target: string; locations: {country: string}[]; measurementOptions: unknown }[] = [];
  const fetcher: typeof fetch = async (url, init) => {
    if (init?.method === "POST") {
      const id = requests.push(JSON.parse(String(init.body)));
      return Response.json({ id: String(id), probesCount: 1 });
    }
    const i = Number(String(url).split("/").at(-1)) - 1;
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
    expect(requests.filter(r => r.type !== "dns").map(r => r.target)).toEqual(load.health?.map(h => h.ip));
    const dns = requests.filter(r => r.type === "dns");
    for (const t of block.nodes.filter(n => n.kind === "dns")) {
      expect(dns.filter(r => r.target === catalog.meta.check_domain && String(r.locations) === t.ruProbe?.requestId)
        .map(r => r.measurementOptions)).toEqual(["UDP", "TCP"].map(protocol => ({ protocol, resolver: t.ip, query: { type: "A" } })));
    }
    expect(requests.find((r) => r.target === dedicated.ip)?.measurementOptions).toEqual({ protocol: "TCP", port: 443, packets: 2 });
    const render = (time: Date) => renderToStaticMarkup(createElement(ServerGroups, { nodes: [dedicated], now: time, load, block }));
    const html = render(now);
    expect(html).toContain("TCP/443 · 1/1");
    expect(html).toContain("test-dedicated");
    expect(html).toContain("UDP/53");
    expect(html).toContain("Пустое SNI около 5 с · 7");
    expect(html).toContain("Применена");
    expect(html).toContain("v4");
    expect(html).not.toContain(dedicated.secretHash);
    expect(html).not.toContain("Устарело");
    expect(render(new Date(+now + 45 * 60_000))).toContain("Устарело");
  });
});
