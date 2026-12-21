import { expect, it } from "vitest";
import { catalog } from "@/lib/catalog";
import { computeVerdict, decodeBeacon, type BeaconResult, type CheckContextResponse } from "@/lib/diagnostics";
import { proxyRoutes, nodeLabel } from "@/lib/proxy-routes";

const missing: BeaconResult = { state: "error", error: "timeout", ms: 5000 };
const direct = decodeBeacon({ pereval: false }, 10);
const ctx: CheckContextResponse = {
  checkUrl: "", checkDomain: "", detectedIp: "192.0.2.5", ipv6CheckUrl: null,
  free: { domain: "", dnsIp: "", dotHost: "", dohUrl: "", workerIps: [], routes: {} },
  account: null, dedicated: null, pro: null,
};

it("keeps measured and expected routes separate, including a failed probe", () => {
  const category = catalog.categories.find(c => c.tier === "free" && c.services.length)!;
  const pool = category.services[0]!.pool || category.pool;
  const context = { ...ctx, free: { ...ctx.free, routes: { [pool]: "192.0.2.23" } } };
  const free = decodeBeacon({ pereval: true, tier: "free", mode: "proxy" }, 10);
  const observed = decodeBeacon({ pereval: true, tier: "free", mode: "proxy", nodeIp: "192.0.2.11" }, 30);
  const route = (beacon: BeaconResult, probe: BeaconResult) =>
    proxyRoutes(context, beacon, { [pool]: probe }).find(r => r.pool === pool);
  expect(route(free, observed)).toMatchObject({ observed: "192.0.2.11", expected: "192.0.2.23" });
  for (const beacon of [free, direct, missing]) {
    expect(route(beacon, missing)).toMatchObject({ observed: undefined, expected: "192.0.2.23" });
  }
  expect(nodeLabel("free", catalog.free.dns_ip)).toContain("Primary");
});

it("uses the account prediction for Pro, excluding disabled categories", () => {
  const category = catalog.categories.find(c => c.services.length)!;
  const pool = category.services[0]!.pool || category.pool;
  const context: CheckContextResponse = { ...ctx, account: {
    authenticated: true, mode: "proxy", subscriptionStatus: "active", ipBound: false,
    ipInDynamicAcl: true, dynamicAclExpiresAt: null, lastDnsSeenAt: null, dohUrl: null, dotHost: null,
    disabledCategories: [], routes: { [pool]: null },
  } };
  const pro = decodeBeacon({ pereval: true, tier: "pro", mode: "proxy", route: "primary" }, 10);
  const legacy = decodeBeacon({ pereval: true, tier: "pro", mode: "proxy" }, 10);
  const legacyRow = proxyRoutes(context, legacy, {}).find(r => r.pool === pool);
  expect(legacyRow).toBeDefined();
  expect(legacyRow?.expected).toBe(catalog.pro?.backup ? undefined : null);
  const rows = proxyRoutes(context, pro, {});
  expect(rows.every(r => r.tier === "pro")).toBe(true);
  expect(rows.find(r => r.pool === pool)?.expected).toBeNull();
  context.account!.disabledCategories.push(category.id);
  expect(proxyRoutes(context, pro, {}).flatMap(r => r.categories)).not.toContain(category.name);
});

it("shows only the personal server for Dedicated, with confirmation only on a successful ping", () => {
  const dnsIp = "192.0.2.10";
  const context = { ...ctx, dedicated: { dnsIp, disabledCategories: [] } };
  const ping = decodeBeacon({ pereval: true, tier: "dedicated", mode: "proxy", nodeIp: dnsIp }, 10);
  expect(proxyRoutes(context, ping, {})).toMatchObject([{ tier: "dedicated", observed: dnsIp, expected: dnsIp }]);
  expect(proxyRoutes(context, missing, {})).toMatchObject([{ tier: "dedicated", observed: undefined, expected: dnsIp }]);
});

it("does not claim that DNS is off when a pool actually relayed the request", () => {
  const pro = decodeBeacon({ pereval: true, tier: "pro", mode: "proxy", nodeIp: "192.0.2.11" }, 30);
  const poolProbes = { default: pro };
  const verdict = computeVerdict({ beacon: direct, poolProbes, probes: [], account: null });
  expect(verdict.kind).toBe("partial");
  expect(proxyRoutes(ctx, direct, poolProbes).some(r => r.tier === "free")).toBe(false);
});
