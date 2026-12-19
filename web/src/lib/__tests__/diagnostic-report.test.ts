import { beforeEach, describe, expect, it, vi } from "vitest";
import { POST } from "@/app/api/check/report/route";
import { diagnosticReport, reportId } from "@/lib/diagnostic-report";
import { detectNetwork } from "@/lib/network-asn";
import { resetRateLimits } from "@/lib/ratelimit";
import { env } from "@/lib/env";

const { values } = vi.hoisted(() => ({ values: vi.fn() }));
vi.mock("@/lib/db/client", () => ({
  db: () => ({ insert: () => ({ values }) }),
  schema: { diagnosticReports: {} },
}));

const row = "free.doh|ok|free-primary|200|0.001|0.012|0.054|0.085|no";
const body = "v2|windows|wifi\r\n" + row + "\r\n";
function post(data = body, origin = env().PUBLIC_ORIGIN, ip = "8.8.8.8") {
  return POST(new Request("http://localhost/api/check/report", {
    method: "POST", body: data, headers: {
      "Content-Type": "text/plain", "Content-Length": String(Buffer.byteLength(data)),
      "X-Real-IP": ip, "X-Forwarded-For": "127.0.0.1", origin,
    },
  }));
}

describe("приём диагностики", () => {
  beforeEach(() => {
    resetRateLimits();
    values.mockReset();
  });
  it("выдаёт ID после записи, определяет сеть на сервере и не сохраняет IP", async () => {
    const response = await post();
    expect(response.status).toBe(201);
    const [id, label] = (await response.text()).split("\n");
    expect(id).toMatch(reportId);
    expect(label).toContain("AS15169");
    const saved = values.mock.calls[0]![0];
    expect(saved).toMatchObject({
      id, asn: "15169", provider: expect.stringMatching(/Google/),
      report: { version: 2, os: "windows", network: "wifi", checks: [{ name: "free.doh", tls: 54, first: 85 }] },
    });
    expect(JSON.stringify(saved)).not.toContain("8.8.8.8");
  });
  it("определяет IPv6 и допускает неизвестную сеть", async () => {
    expect((await detectNetwork("2001:4860:4860::8888"))?.asn).toBe("15169");
    expect((await post(body, undefined, "127.0.0.1")).status).toBe(201);
    expect(values.mock.calls[0]![0].asn).toBeUndefined();
  });
  it("принимает LF и время в секундах из curl в Bash", () => {
    const data = diagnosticReport.parse("v2|linux|mobile\npro.dot|pro-refused|-|000|0|0|0|0|-\n" + row);
    expect(data.checks[1]?.first).toBe(85);
  });
  it.each([body + row, "v2|linux|wifi", body.replace("wifi", "AS42"), body.replace("ok", "MY_TOKEN"),
    body.replace("free-primary", "192.0.2.1"), body.replace("free.doh", "secret"), body.replace("0.054", "-2"),
    body.replace("|no", "|no|other")])("не принимает произвольные поля или дубли (%#)", async data => {
    expect((await post(data)).status).toBe(400);
    expect(values).not.toHaveBeenCalled();
  });
  it("проверяет Origin, размер и лимит", async () => {
    expect((await post(body, "https://example.org")).status).toBe(403);
    expect((await post("X".repeat(8193))).status).toBe(413);
    resetRateLimits();
    for (let i=0; i<10; i++) expect((await post()).status).toBe(201);
    expect((await post()).status).toBe(429);
  });
  it("не выдаёт ID при сбое записи", async () => {
    const log = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      values.mockRejectedValueOnce(new Error("offline"));
      const response = await post();
      expect(response.status).toBe(500);
      expect(await response.text()).not.toContain("PV-");
    } finally { log.mockRestore(); }
  });
});
