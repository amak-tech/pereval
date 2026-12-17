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
function fixture(result: (key: string, asn: number, attempt: number) => Outcome | undefined = () => undefined) {
  const reports = new Map<string, GlobalpingMeasurementResult[]>();
  const requests: Record<string, unknown>[] = [];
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
      reports.set(
        id,
        [8359, 12389, 3216].map((asn) => ({
          probe: { country: "RU", city: "Moscow", asn },
          result:
            result(key, asn, round) ??
            (protocol === "UDP"
              ? { status: "finished", statusCode: 5 }
              : { status: "finished", stats: { total: 2, rcv: 2, avg: 42 } }),
        })),
      );
      return Response.json({ id, probesCount: 3 }, { status: 202 });
    }
    const id = String(url).split("/").at(-1)!;
    return Response.json({ id, status: "finished", results: reports.get(id) });
  };
  return { requests, attempts, opts: { fetcher, token: "", sleep: async () => {}, pollDelaysMs: [0] } };
}

it("tests only the server IP in three Russian networks and accepts REFUSED for an unbound probe", async () => {
  const { requests, opts } = fixture();
  const report = await probeDedicated(ip, opts);
  expect(report.status).toBe("ok");
  expect(requests).toHaveLength(4);
  for (const [i, port] of [53, 53, 443, 853].entries()) {
    expect(requests[i]).toEqual({
      type: i === 0 ? "dns" : "ping",
      target: i === 0 ? "pereval.top" : ip,
      locations: [3216, 8359, 12389].map((asn) => ({ country: "RU", asn, limit: 1 })),
      measurementOptions:
        i === 0 ? { protocol: "UDP", resolver: ip, query: { type: "A" } } : { protocol: "TCP", packets: 2, port },
    });
  }
  await expect(probeDedicated("127.0.0.1", opts)).rejects.toThrow();
  expect(requests).toHaveLength(4);
});

it("rechecks failed ports and flags repeated failures in one provider even when ping finished", async () => {
  const { attempts, opts } = fixture((key, asn) => {
    if (asn !== 3216) return;
    if (key === "UDP/53") return { status: "failed", rawOutput: ";; communications error: timed out" };
    if (key === "TCP/853") return lost;
  });
  const report = await probeDedicated(ip, opts);
  expect(report.status).toBe("failed");
  expect(report.failures).toEqual(["Билайн UDP/53", "Билайн TCP/853"]);
  expect(Object.fromEntries(attempts)).toEqual({ "UDP/53": 2, "TCP/53": 1, "TCP/443": 1, "TCP/853": 2 });
});

it("does not call a transient loss or a Globalping outage a confirmed server failure", async () => {
  const recovered = fixture((_, __, round) => (round === 1 ? lost : undefined));
  expect((await probeDedicated(ip, recovered.opts)).status).toBe("ok");
  const incomplete = fixture((_, asn, round) => (asn === 8359 ? (round === 1 ? lost : { status: "offline" }) : undefined));
  expect((await probeDedicated(ip, incomplete.opts)).status).toBe("unknown");
  const limited = await probeDedicated(ip, { ...incomplete.opts, fetcher: async () => new Response("", { status: 429 }) });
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
        const messages = await tx`select * from mail_outbox where id='dedicated-ru:ru-instance'`;
        expect(messages).toHaveLength(scenario === "stale" ? 0 : 1);
        if (scenario !== "stale") {
          const mail = messages[0]!;
          expect(mail.to).toBe("operator@example.org");
          expect(mail.text).toContain("client@example.org");
          expect(mail.text).toContain("TCP/853");
          expect(mail.html).toContain("/admin/dedicated#user-ru-user");
          expect(mail.subject.includes("⚠")).toBe(scenario !== "ok");
          if (scenario === "failed") expect(mail.text).toContain("Билайн TCP/443");
          if (scenario === "unknown") expect(mail.text).toContain("Недостаточно данных");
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
