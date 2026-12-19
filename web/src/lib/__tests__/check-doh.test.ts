import { describe, expect, it } from "vitest";
import { beaconQuery, inspectAnswer } from "@/lib/check-doh";
import { GET } from "@/app/api/check/script/route";
import { catalog } from "@/lib/catalog";

describe("проверка DNS в браузере", () => {
  const request = beaconQuery("check.example.org", 0x31ff);
  const response = new Uint8Array([...request, 192, 12, 0, 1, 0, 1, 0, 0, 0, 60, 0, 4, 192, 0, 2, 1]);
  response[2] = 0x81;
  response[7] = 1;
  it("принимает только ожидаемый адрес маячка", () => {
    expect(inspectAnswer(request, response, "192.0.2.1")).toBeNull();
    expect(inspectAnswer(request, response, "192.0.2.2")).toContain("Другой");
  });
  it.each([0, 2, 3, 5, 7, 13, request.length, request.length + 3, request.length + 5, request.length + 11])("отвергает повреждённый ответ, байт %i", i => {
    const changed = response.slice();
    changed[i] = 255;
    expect(inspectAnswer(request, changed, "192.0.2.1")).toBeTruthy();
  });
  it("не принимает обрезанный пакет", () => {
    for (let i = 0; i < response.length; i++) expect(inspectAnswer(request, response.slice(0, i), "192.0.2.1")).toBeTruthy();
  });
});

describe("выдача диагностики", () => {
  it.each(["windows", "linux", "macos"])("включает только публичную конфигурацию для %s", async os => {
    const res = await GET(new Request("https://example.org/api/check/script?os=" + os + "&token=PRIVATE", { headers: { Cookie: "PRIVATE" } }));
    expect(res.headers.get("content-disposition")).toContain("pereval-" + os + (os === "windows" ? ".ps1" : ".sh"));
    const text = await res.text();
    expect(text).toContain(catalog.free.dns_ip);
    expect(text).not.toMatch(/@(?:CONFIG|WIRE|ORIGIN|OS)@|python/i);
    expect(text).not.toContain("PRIVATE");
    expect(text).toContain(os === "windows" ? "Test-DnsAnswer" : "inspect_dns");
    expect(text).toContain(os === "windows" ? "LocalOnly" : "--local");
    expect(text).toContain("/api/check/report");
  });
  it("не подставляет имя из запроса", async () => {
    expect((await GET(new Request("https://example.org/api/check/script?os=../file"))).status).toBe(400);
  });
});
