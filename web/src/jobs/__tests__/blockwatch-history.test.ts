import postgres from "postgres";
import { drizzle } from "drizzle-orm/postgres-js";
import { renderToStaticMarkup } from "react-dom/server";
import { expect, it, vi } from "vitest";
import { schema } from "@/lib/db/client";
import { blockwatchDue, HISTORY_MS, historyRows, readBlockwatchHistory, saveBlockwatchHistory, withBlockwatchLock } from "../blockwatch-history";
import type { BlockWatchReport, RuProbeSummary } from "../blockwatch";
import HistoryPage from "@/app/admin/infra/blockwatch/page";

let client: ReturnType<typeof postgres>;
vi.mock("@/lib/db/client", async original => ({
  ...(await original<typeof import("@/lib/db/client")>()),
  sql: () => client,
  db: () => drizzle(client, { schema }),
}));
vi.mock("@/lib/admin-auth", () => ({ requireAdminPage: vi.fn() }));

const ip = "192.0.2.191";
const first: RuProbeSummary = { requestId: "private-measurement", total: 1, ok: 0, responded: 1, error: null,
  nodes: [{ asn: 12389, city: "Ilanskiy", node: "probe", ok: false, stage: "tls", error: "TLS", latencyMs: 15000 }] };
const final: RuProbeSummary = { ...first, first, total: 2, ok: 1, nodes: [
  { asn: 12389, city: "Ilanskiy", node:"probe", ok: true, error: null, latencyMs: 350 },
  { asn: 8359, city: "Tyumen", node:"probe", ok: null, stage: "probe", error: "Недостаточно квоты", latencyMs: null },
] };

function report(time: number): BlockWatchReport {
  const checkedAt = new Date(time).toISOString();
  return { checkedAt, ruNodes: [], nodes: [{
    checkedAt, name:"test-vps", tier:"dedicated", kind:"dedicated", ip, pools:[], cpReachable:true, probeTcp443:true,
    method:"HTTPS/443", ruProbe: final, publicProbe:{host:"beacon.example.org",closed:true}, trafficSkew:null,
    status:"unknown", reason:"partial", consecutiveBad:0, alertedAt:null,
    dedicatedHttps:{pool:"Dedicated", host:"beacon.example.org", ok:true, stage:"beacon", latencyMs:27, error:null},
  }] };
}

it("stores the first result and the final one without raw measurement data", () => {
  const rows = historyRows(report(Date.now()));
  expect(rows).toHaveLength(2);
  expect(rows[0]).toMatchObject({ ok:true, cpHttps:true, closed:true, first:{ok:false,error:"TLS"} });
  expect(rows[1]).toMatchObject({ ok:null,first:null });
  expect(JSON.stringify(rows)).not.toContain("private-measurement");
});

it.skipIf(!process.env.DEDICATED_TEST_DATABASE_URL)("filters the last 72 hours, purges expired data and prevents simultaneous runs", async () => {
  client = postgres(process.env.DEDICATED_TEST_DATABASE_URL!);
  const now = new Date();
  try {
    await withBlockwatchLock(async () => {
      await expect(withBlockwatchLock(async () => true)).rejects.toMatchObject({ status:409 });
      await saveBlockwatchHistory(report(+now - HISTORY_MS));
      await saveBlockwatchHistory(report(+now - HISTORY_MS + 1));
      await saveBlockwatchHistory(report(+now));
    });
    const data = await readBlockwatchHistory({ ip, asn:12389, city:"Ilanskiy", tier:"dedicated" }, now);
    expect(data.rows).toHaveLength(2);
    expect(data.summary[0]).toMatchObject({total:2, measured:2, passed:2, avg:350});
    const missing = await readBlockwatchHistory({ip,result:"missing"}, now);
    expect(missing.rows).toHaveLength(2);
    expect(missing.summary.find(s => s.asn === 8359)).toMatchObject({measured:0,passed:0,avg:null});
    expect(await blockwatchDue(now)).toBe(false);
    const rows = await client`select id from blockwatch_history where ip=${ip}`;
    expect(rows).toHaveLength(4);
    const html = renderToStaticMarkup(await HistoryPage({searchParams:Promise.resolve({ip,asn:"12389"})}));
    expect(html).toContain("Иланский");
    expect(html).toContain("Окно закрыто");
    expect(html).toContain("Первый замер");
    expect(html).not.toContain("private-measurement");
  } finally {
    await client`delete from blockwatch_history where ip=${ip}`;
    await client.end({ timeout: 1 });
  }
});
