import { execFileSync, spawnSync } from "node:child_process";
import { expect, it, vi } from "vitest";
import { GET as script } from "@/app/api/check/script/route";
import { catalog, proMirrors } from "@/lib/catalog";
import { buildSupportReport, computeVerdict, decodeBeacon, type CheckAccountContext } from "@/lib/diagnostics";
import { diagnosticReport } from "@/lib/diagnostic-report";
import { proxyRoutes } from "@/lib/proxy-routes";

vi.mock("@/generated/services.json", async original => {
  const { default: raw } = await original<{ default: typeof import("@/generated/services.json") }>();
  const mirrors = Object.fromEntries(raw.pro.workers.map((w, i) => [w.name, "192.0.2." + (i + 2)]));
  return { default: { ...raw, pro: { ...raw.pro, backup: { domain: "ru.pro.example.org", dns_ip: "192.0.2.1", mirrors } } } };
});

vi.mock("@/lib/auth", () => ({ auth: async () => ({ user: { id: "subscriber" } }) }));
vi.mock("@/lib/db/client", async original => {
  const lib = await original<typeof import("@/lib/db/client")>();
  const db = {
    select: () => db,
    from: (table: unknown) => ({
      innerJoin: () => db,
      where: () => {
        if (table === lib.schema.subscriptions) return { orderBy: async () => [
          { plan: "pro", status: "active", periodEnd: new Date(Date.now() + 3600000) },
        ] };
        if (table === lib.schema.accessTokens) return { orderBy: async () => [{ token: "private" }] };
        if (table === lib.schema.userPolicy) return { limit: async () => [{ preferredRegion: "eu" }] };
        return [];
      },
    }),
    innerJoin: () => db, where: () => db, orderBy: () => db, limit: async () => [],
  };
  return { ...lib, db: () => db };
});

const mirror = proMirrors()[0]!;
const pool = mirror.exit.pools[0]!;
const beacon = decodeBeacon({ pereval: true, tier: "pro", mode: "proxy", route: "backup" }, 12);
const poolProbes = { [pool]: decodeBeacon({ pereval: true, tier: "pro", mode: "proxy", nodeIp: mirror.exit.ip }, 30) };
const account: CheckAccountContext = {
  authenticated: true, mode: "proxy", subscriptionStatus: "active", ipBound: true, ipInDynamicAcl: false,
  dynamicAclExpiresAt: null, lastDnsSeenAt: null, disabledCategories: [], dohUrl: "https://example.org/dns/private",
  dotHost: "private.example.org", routes: { [pool]: "192.0.2.222" }, backupRoutes: { [pool]: mirror.ip },
};

it("previews both resolvers independently without using the subscriber token", async () => {
  const { GET } = await import("@/app/api/check/context/route");
  const fetcher = vi.fn(async (url: string) => {
    if (url === "https://" + catalog.pro!.domain + "/check-routes") throw new Error("timeout");
    return Response.json({ [pool]: mirror.ip, _switch: { [pool]: mirror.exit.ip } });
  });
  vi.stubGlobal("fetch", fetcher);
  try {
    const response = await GET(new Request("https://example.org/api/check/context"));
    const account = (await response.json()).account;
    expect(account).toMatchObject({ routes: {}, backupRoutes: { [pool]: mirror.ip },
      backupSwitches: { [pool]: mirror.exit.ip }, preferredRegion: "eu" });
    expect(account.switches).toBeUndefined();
    expect(fetcher).toHaveBeenCalledWith("https://ru.pro.example.org/check-routes",
      expect.objectContaining({ headers: { "X-Check-User": "subscriber", "X-Check-Region": "eu" } }));
    expect(JSON.stringify(fetcher.mock.calls)).not.toContain("private");
  } finally {
    vi.unstubAllGlobals();
  }
});

it("compares the exit to the backup prediction and keeps the entry a prediction", () => {
  const context = {
    checkUrl: "", checkDomain: "", detectedIp: null, ipv6CheckUrl: null, dedicated: null, pro: null,
    free: { domain: "", dnsIp: "", dotHost: "", dohUrl: "", workerIps: [], routes: {} }, account,
  };
  const row = proxyRoutes(context, beacon, poolProbes).find(r => r.pool === pool);
  expect(row).toMatchObject({ expected: mirror.exit.ip, observed: mirror.exit.ip, mirror, backup: true });
  const unavailable = { ...context, account: { ...account, backupRoutes: { [pool]: null } } };
  expect(proxyRoutes(unavailable, beacon, {}).find(r => r.pool === pool)?.expected).toBeNull();
  const node = { host: "example.org", label: "Pro", ms: 20, ok: false };
  const inputs = { beacon, poolProbes, account, probes: [] };
  const verdict = computeVerdict({ ...inputs, nodeHealth: [{ ...node, id: "pro" }] });
  expect(verdict.kind).toBe("ok");
  expect(computeVerdict({ ...inputs, nodeHealth: [{ ...node, id: "backup" }] }).kind).toBe("partial");
  const report = buildSupportReport({ ...inputs, timestampIso: "", verdict });
  expect(report).toContain("route=backup");
  expect(report).toContain(mirror.name + " → " + mirror.exit.name);
  expect(report).not.toContain("private");
});

const cases = [[mirror.ip, mirror.exit.ip], [mirror.ip, mirror.ip], [mirror.ip, "192.0.2.244"], [mirror.exit.ip, mirror.exit.ip]];
const results = ["pro", "mismatch", "mismatch", "pro"];

it("checks the exact mirror and exit pair in the Bash report", async () => {
  const source = await (await script(new Request("https://example.org/?os=linux"))).text();
  expect(source).toContain("dns pro-ru ru.pro.example.org 192.0.2.1");
  const input = [source.slice(source.indexOf("config='"), source.indexOf("network=unknown")),
    source.slice(source.indexOf("check_pool_exit()"), source.indexOf("probe_http()")),
    ...cases.map(([ip, exit]) => `result=pro; check_pool_exit ${ip} '{"nodeIp":"${exit}"}'; echo "$result"`)].join("\n");
  expect(execFileSync("bash", [], { input, encoding: "utf8" }).trim().split("\n")).toEqual(results);
  expect(diagnosticReport.safeParse(`v2|linux|wifi\npro-ru.dot|pro-refused|-|000|0|0|0|0|-\npool.${pool}|pro|${mirror.name}|200|0|0|0|0|no`).success).toBe(true);
});

it.skipIf(spawnSync("pwsh", ["-Version"]).status !== 0)("checks the exact pair in Windows reports", async () => {
  const source = await (await script(new Request("https://example.org/?os=windows"))).text();
  const input = [source.slice(source.indexOf("$config ="), source.indexOf("$curl =")),
    "function Get-Lookup { 'unused','no' }; function Get-NodeName { 'other' }; function Add-Row {}",
    "$bodyFile = [IO.Path]::GetTempFileName(); $LASTEXITCODE = 0",
    "$curl = { '200|0|0|0|0|' + $entry + '|application/json' }",
    source.slice(source.indexOf("function Invoke-HttpCheck"), source.indexOf("if (!$LocalOnly)")),
    ...cases.map(([ip, exit]) => `$entry='${ip}'; [IO.File]::WriteAllText($bodyFile,'{"pereval":true,"tier":"pro","mode":"proxy","nodeIp":"${exit}"}'); Invoke-HttpCheck pool.test example.org`),
    "Remove-Item $bodyFile"].join("\n");
  expect(execFileSync("pwsh", ["-NoProfile", "-NonInteractive", "-Command", input], { encoding: "utf8" })
    .trim().split(/\r?\n/)).toEqual(results);
}, 15000);
