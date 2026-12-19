import { expect, it, vi } from "vitest";
import { availablePoints, INTERVAL_MS, monitorPoints, pairs, pinnedResults, planRound, readLimits } from "../blockwatch-plan";
import { classifyNodeBlockStatus, evaluateBlockAlertState, parseGlobalpingHttpResult, probeFromRussia,
  runGlobalping, type BlockWatchTarget, type RuProbeSummary } from "../blockwatch";

const epoch = new Date(0);
const relay: BlockWatchTarget = {
  ip: "192.0.2.18", name: "test", tier: "free", kind: "worker", pools: ["default"],
  probeHost: "", probeTcp443: true, weight: 1,
};
const dns = { ...relay, ip: "192.0.2.19", kind: "dns" as const };
const full = { limit: 250, remaining: 250, reset: 0 };
const probes = pairs[0].map(p => ({
  probe: { country: "RU", asn: p.asn, city: p.city },
  result: { status: "finished", statusCode: 200, rawBody: "ok", tls: { authorized: true } },
}));

it("covers all primary locations in four rounds regardless of registration order", () => {
  const visits = [0,1,2,3].map(i => {
    const plan = planRound(i % 2 ? [relay, dns] : [dns, relay], new Date(i * INTERVAL_MS), full);
    expect(plan.quota.report.baseline).toBe(8);
    const points = plan.options(relay).points;
    expect(new Set(points.map(p => p.asn)).size).toBe(2);
    return points;
  });
  expect(new Set(visits.flat())).toEqual(new Set(pairs.flat()));
});

it("uses available alternatives without reporting them as the requested city", async () => {
  const fetcher = vi.fn(async () => Response.json([pairs[0][1], monitorPoints[8]].map(p =>
    ({ location: { country: "RU", asn: p!.asn, city: p!.city } }))));
  const available = await availablePoints("https://example.test", {fetcher});
  const options = planRound([relay], epoch, full, available).options(relay);
  expect(options.points).toEqual([pairs[0][1], monitorPoints[8]]);
  expect(options.unavailable).toEqual([pairs[0][0]]);
  expect(planRound([relay], epoch, full, new Set()).options(relay).skip).toBe(true);
});

it("matches reordered measurements strictly and keeps unknown slots", () => {
  const parse = (results: typeof probes) => pinnedResults({ results }, pairs[0], parseGlobalpingHttpResult);
  expect(parse([...probes].reverse()).nodes.map(n => n.city)).toEqual(pairs[0].map(p => p.city));
  const other = probes[0]!;
  for (const change of [{ country: "DE" }, { asn: 3216 }, { city: "Moscow" }]) {
    const result = parse([{ ...other, probe: { ...other.probe, ...change } } as typeof other, probes[1]!]);
    expect(result).toMatchObject({ ok: 1, total: 2, responded: 1 });
    expect(result.nodes[0]?.ok).toBeNull();
    expect(classifyNodeBlockStatus({ cpReachable: true, ruProbe: result, probeTcp443: true, trafficSkew: null }).status).toBe("unknown");
  }
  expect(parse([other,other]).responded).toBe(0);
});

it("allocates baseline first and shares remaining quota with the next sweep", async () => {
  const tiny = planRound([relay, dns], epoch, { ...full, remaining: 12, reset: 2700 });
  expect(tiny.options(dns).skip).toBe(false);
  expect(tiny.options(relay).skip).toBe(true);
  expect(tiny.quota.reserveRetry(1)).toBe(false);
  const normal = planRound([relay, dns], epoch, full);
  expect(normal.quota.reserveRetry(4)).toBe(true);
  expect(normal.quota.reserveRetry(1)).toBe(false);
  expect(planRound([relay], epoch, null).quota.reserveRetry(1)).toBe(false);
  const fetcher = vi.fn(async () => Response.json({rateLimit: { measurements: { create: full }}}));
  expect(await readLimits("https://example.test", { fetcher, token: "test" })).toEqual(full);
  expect(fetcher).toHaveBeenCalledWith("https://example.test/limits", expect.objectContaining({headers:{ Authorization:"Bearer test" }}));
});

it("pins the requested cities on the wire and does not shrink the expected count", async () => {
  const plan = planRound([relay], epoch, full);
  const fetcher: typeof fetch = async (_, init) => {
    if (init?.method === "POST") {
      expect(JSON.parse(String(init.body)).locations).toEqual(pairs[0].map(({asn,city}) => ({country:"RU",limit:1,asn,city})));
      return Response.json({ id: "request", probesCount: 1 });
    }
    return Response.json({ status: "finished", results: [probes[1]] });
  };
  const result = await probeFromRussia(relay, { ...plan.options(relay), fetcher, pollDelaysMs:[0] });
  expect(result.ruProbe.total).toBe(2);
  expect(result.ruProbe.nodes[0]?.ok).toBeNull();
  expect(plan.quota.report.requested).toBe(2);
});

it("stops new POSTs after 429 and never counts a quota failure as a network loss", async () => {
  const options = planRound([relay,dns], epoch, full).options(relay);
  const fetcher = vi.fn(async () => new Response("", {status:429}));
  const send = () => runGlobalping({type:"http",target:relay.ip,locations:"id",measurementOptions:{}},
    parseGlobalpingHttpResult,{...options,fetcher});
  expect((await send()).error).toContain("429");
  expect(await send()).toMatchObject({ok:0,responded:0});
  expect(fetcher).toHaveBeenCalledTimes(1);
  expect(options.quota.reserveRetry(1)).toBe(false);
});

it("does not clear a city-specific incident on success from a different city", () => {
  function observe(city: string, ok: boolean): Record<string,RuProbeSummary> {
    return { "HTTPS/443": {ok:Number(ok),total:1,responded:1,requestId:null,error:null,
      nodes:[{ok,asn:12389,city,node:city,latencyMs:null,error:null}]} };
  }
  const opts = { now: epoch, ruResponded: 2, cooldownMinutes: 360 };
  const start = evaluateBlockAlertState({...opts,prev:null,status:"blocked",observations:observe("Ilanskiy",false)});
  const other = evaluateBlockAlertState({...opts,prev:start.nextState,status:"ok",observations:observe("Kostroma",true)});
  expect(other.recovered).toBe(false);
  expect(evaluateBlockAlertState({...opts,prev:other.nextState,status:"ok",observations:observe("Ilanskiy",true)}).recovered).toBe(true);
});
