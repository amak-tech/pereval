import { expect, it, vi } from "vitest";
import postgres from "postgres";
import { sql } from "@/lib/db/client";
import { env } from "@/lib/env";
import { checkIssuedDedicated, probeDedicated } from "../dedicated-ru-check";
import type { GlobalpingMeasurementResult } from "../blockwatch";

vi.mock("@/lib/db/client", async (original) => ({
  ...(await original<typeof import("@/lib/db/client")>()),
  sql: vi.fn(),
}));

type Outcome = NonNullable<GlobalpingMeasurementResult["result"]>;
const ip = "192.0.2.8";
const lost = { status: "finished", stats: { total: 2, rcv: 0, avg: null } };
const timeout = { status: "failed", rawOutput: ";; communications error: timed out" };
const beacon = { pereval: true, tier: "dedicated", mode: "proxy", nodeIp: ip };
const https = { status: "finished", statusCode: 200, resolvedAddress: ip, tls: { authorized: true }, rawBody: JSON.stringify(beacon) };
type Location = { country: string; city: string; asn: number; limit: number };
function fixture(result: (key: string, asn: number, attempt: number, city: string) => Outcome | undefined = () => undefined) {
  const reports = new Map<string, GlobalpingMeasurementResult[]>();
  const requests: { locations: Location[]; measurementOptions: Record<string, unknown> }[] = [];
  const attempts = new Map<string, number>();
  const fetcher: typeof fetch = async (url, init) => {
    if (init?.method === "POST") {
      const body = JSON.parse(String(init.body));
      requests.push(body);
      const { protocol, port } = body.measurementOptions;
      const key = protocol + "/" + (port ?? 53);
      const round = (attempts.get(key) ?? 0) + 1;
      attempts.set(key, round);
      const id = String(requests.length);
      const normal = body.type === "dns" ? { status: "finished", statusCode: 5 }
        : body.type === "ping" ? { status: "finished", stats: { total: 2, rcv: 2, avg: 42 } }
        : protocol === "HTTPS" ? https : { status: "finished", statusCode: 403 };
      // Globalping can reorder results and omit offline locations.
      reports.set(id, body.locations.map(({ country, city, asn }: Location) => ({
        probe: { country, city, asn },
        result: result(key, asn, round, city) ?? normal,
      })).filter((r: GlobalpingMeasurementResult) => r.result?.status !== "offline").reverse());
      return Response.json({ id, probesCount: body.locations.length }, { status: 202 });
    }
    const id = String(url).split("/").at(-1)!;
    return Response.json({ id, status: "finished", results: reports.get(id) });
  };
  return { requests, attempts, opts: { fetcher, token: "", sleep: async () => {}, pollDelaysMs: [0] } };
}

it("checks actual DNS, TCP connectivity, HTTP ACL and the HTTPS relay in the same nine locations", async () => {
  const { requests, opts } = fixture();
  const report = await probeDedicated(ip, opts);
  expect(report.status).toBe("ok");
  const locations = [
    [12389, "Kostroma"], [12389, "Yoshkar-Ola"], [12389, "Ilanskiy"],
    [51570, "Saint Petersburg"], [35807, "Saint Petersburg"], [41733, "Saint Petersburg"], [28762, "Saint Petersburg"],
    [3216, "Novosibirsk"], [8359, "Novosibirsk"],
  ].map(([asn, city]) => ({ country: "RU", asn, city, limit: 1 }));
  expect(requests).toEqual([
    ...["UDP", "TCP"].map(protocol => ({
      type: "dns", target: "pereval.top", locations, measurementOptions: { protocol, resolver: ip, query: { type: "A" } },
    })),
    ...[853, 443].map(port => ({
      type: "ping", target: ip, locations, measurementOptions: { protocol: "TCP", packets: 2, port },
    })),
    { type: "http", target: ip, locations, measurementOptions: {
      protocol: "HTTP", port: 80, request: { host: "check.pereval.test", path: "/ping", method: "GET" },
    } },
    { type: "http", target: ip, locations, measurementOptions: {
      protocol: "HTTPS", port: 443, request: { host: "check-dedicated-proxy.pereval.test", path: "/ping", method: "GET" },
    } },
  ]);
  await expect(probeDedicated("127.0.0.1", opts)).rejects.toThrow();
  expect(requests).toHaveLength(6);
});

it("retries only the affected city and protocol even when TCP/443 is open", async () => {
  const { requests, opts } = fixture((key, asn, round, city) => {
    if (key === "UDP/53" && asn === 3216) return timeout;
    if (key === "TCP/853" && asn === 3216) return lost;
    if (key === "TCP/53" && city === "Ilanskiy" && round === 1) return timeout;
    if (key === "HTTPS/443" && city === "Kostroma") return { status: "failed", rawOutput: "Request timed out during the TLS handshake." };
  });
  const report = await probeDedicated(ip, opts);
  expect(report.status).toBe("failed");
  expect(report.failures).toEqual([
    "Билайн AS3216, Новосибирск · UDP/53", "Билайн AS3216, Новосибирск · TCP/853", "Ростелеком AS12389, Кострома · HTTPS/443",
  ]);
  expect(requests.slice(6).map(r => r.locations.map(l => l.city))).toEqual([["Novosibirsk"], ["Ilanskiy"], ["Novosibirsk"], ["Kostroma"]]);
  expect(report.summary).toContain("HTTPS/443 · 8/9");
  expect(report.summary).toContain("TCP/53 · 9/9");
});

it.each([
  { ...https, statusCode: 404 },
  { ...https, rawBody: "{}" },
  { ...https, rawBody: "unexpected" },
  { ...https, rawBody: JSON.stringify({ ...beacon, nodeIp: "192.0.2.9" }) },
  { ...https, rawBody: JSON.stringify({ ...beacon, tier: "pro" }) },
  { ...https, tls: { authorized: false } },
])("rejects an invalid HTTPS beacon %j", async (response) => {
  const { opts } = fixture((key, asn) => key === "HTTPS/443" && asn === 35807 ? response : undefined);
  expect((await probeDedicated(ip, opts)).failures).toEqual(["SkyNet AS35807, Санкт-Петербург · HTTPS/443"]);
});

it("treats a possible DNS interception and missing locations as inconclusive", async () => {
  const { opts } = fixture((key, _, round, city) => {
    if (key === "UDP/53" && city === "Ilanskiy") return { status: "finished", statusCode: 0 };
    if (key === "TCP/53" && city === "Kostroma") return round === 1 ? timeout : { status: "offline" };
    if (key === "HTTPS/443" && city === "Yoshkar-Ola") return { ...timeout, failureSource: "probe" };
  });
  const report = await probeDedicated(ip, opts);
  expect(report.status).toBe("unknown");
  expect(report.failures).toEqual([]);
  expect(report.summary[0]).toContain("8/9");
  expect(report.summary[1]).toContain("8/9");
  expect(report.summary).toContain("HTTPS/443 · 8/9 · без подтверждения 1");
});

it("distinguishes a legacy node rejecting an unbound probe from a timed-out handshake", async () => {
  const { opts } = fixture((key, _, __, city) => {
    if (key !== "HTTPS/443") return;
    return { status: "failed", rawOutput: city === "Kostroma"
      ? "Request timed out during the TLS handshake."
      : "Client network socket disconnected before secure TLS connection was established" };
  });
  const legacy = await probeDedicated(ip, { ...opts, legacyNode: true });
  expect(legacy.failures).toEqual(["Ростелеком AS12389, Кострома · HTTPS/443"]);
  expect(legacy.summary).toContain("HTTPS/443 · 0/9 · без подтверждения 8");
  expect((await probeDedicated(ip, opts)).failures).toHaveLength(9);
});

it("does not call a transient loss or a Globalping outage a confirmed server failure", async () => {
  const recovered = fixture((_, __, round) => (round === 1 ? timeout : undefined));
  expect((await probeDedicated(ip, recovered.opts)).status).toBe("ok");
  const limited = await probeDedicated(ip, { ...recovered.opts, fetcher: async () => new Response("", { status: 429 }) });
  expect(limited.status).toBe("unknown");
  expect(limited.failures).toEqual([]);
});

it.skipIf(!process.env.DEDICATED_TEST_DATABASE_URL).each(["ok", "failed", "unknown", "stale"])(
  "queues one admin report per current ready instance, handles %s",
  async (scenario) => {
    const client = postgres(process.env.DEDICATED_TEST_DATABASE_URL!, { max: 1 });
    const before = { ...env() },
      stop = Error("rollback");
    try {
      Object.assign(env(), { DEDICATED_AUTOMATION: "1", LAVA_MOCK: "0", ADMIN_EMAIL: "operator@example.org" });
      await client.begin(async (tx) => {
        vi.mocked(sql).mockReturnValue(Object.assign(tx, { begin: tx.savepoint }) as unknown as ReturnType<typeof sql>);
        await tx`insert into users(id,email) values('ru-user','client@example.org')`;
        await tx`insert into dedicated_servers(id,user_id,slug,location,status) values('ru-server','ru-user','private-host','nl','ready')`;
        await tx`insert into dedicated_instances(id,server_id,provider_id,dc_id,ip,status,monthly_cost_cents_eur)
          values('ru-instance','ru-server','123',104,${ip},'ready',298)`;
        const { requests, opts } = fixture((key, asn) => {
          if (scenario === "unknown") return { status: "offline" };
          if (scenario === "failed" && key === "TCP/443" && asn === 3216) return lost;
        });
        await checkIssuedDedicated(opts);
        expect(requests).toHaveLength(0);
        await tx`update dedicated_instances set ru_check_at=now() where id='ru-instance'`;
        const second = fixture();
        let claimed = false;
        await checkIssuedDedicated({
          ...opts,
          fetcher: async (url, init) => {
            if (!claimed) {
              claimed = true;
              await checkIssuedDedicated(second.opts);
              if (scenario === "stale") await tx`update dedicated_instances set status='released' where id='ru-instance'`;
            }
            return opts.fetcher(url, init);
          },
        });
        expect(claimed).toBe(true);
        expect(second.requests).toHaveLength(0);
        const count = requests.length;
        await checkIssuedDedicated(opts);
        expect(requests).toHaveLength(count);
        expect(JSON.stringify(requests)).not.toMatch(/client@|private-host/);
        const messages = await tx`select * from mail_outbox where id like 'dedicated-ru:%'`;
        const reports = await tx`select value from settings where key='dedicated-ru:ru-instance'`;
        expect(reports).toHaveLength(scenario === "stale" ? 0 : 1);
        expect(messages).toHaveLength(scenario === "stale" ? 0 : 1);
        if (scenario !== "stale") {
          expect(reports[0]?.value).toMatchObject({ status: scenario, ip, report: expect.stringContaining("HTTPS/443") });
          const mail = messages[0]!;
          expect(mail.to).toBe("operator@example.org");
          expect(mail.text).toContain("client@example.org");
          expect(mail.text).toContain("TCP/853");
          expect(mail.text).toContain("HTTPS/443");
          expect(mail.text).toContain("UDP/53");
          expect(mail.html).toContain("/admin/dedicated#user-ru-user");
          expect(mail.subject.includes("⚠")).toBe(scenario !== "ok");
          if (scenario === "failed") expect(mail.text).toContain("Билайн AS3216, Новосибирск · TCP/443");
          if (scenario === "unknown") expect(mail.text).toContain("Недостаточно данных");
          await tx`update dedicated_instances set ru_check_at=now() where id='ru-instance'`;
          await checkIssuedDedicated(fixture().opts);
          await checkIssuedDedicated(fixture().opts);
          expect(await tx`select id from mail_outbox where id like 'dedicated-ru:%'`).toHaveLength(2);
          expect(await tx`select value->>'status' as status from settings where key='dedicated-ru:ru-instance'`).toEqual([{ status: "ok" }]);
        }
        expect(await tx`select * from dedicated_operations where server_id='ru-server'`).toHaveLength(0);
        throw stop;
      });
    } catch (e) {
      if (e !== stop) throw e;
    } finally {
      Object.assign(env(), before);
      await client.end();
    }
  },
);
