import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, expect, it, vi } from "vitest";
import { GET as profile } from "@/app/api/account/dns.mobileconfig/route";
import { GET as certificate } from "@/app/api/internal/v1/node/cert/route";
import { DeviceSetup } from "@/components/account/DeviceSetup";
import { proDns } from "@/lib/pro-dns";

const { primary, backup, readShared } = vi.hoisted(() => ({
  backup: { domain: "ru.pro.test", dns_ip: "192.0.2.2" },
  primary: { domain: "pro.test", dns_ip: "192.0.2.1", backup: undefined as { domain: string; dns_ip: string } | undefined },
  readShared: vi.fn(),
}));
vi.mock("@/lib/catalog", () => ({ catalog: { meta: { name: "Test" }, pro: primary } }));
vi.mock("@/lib/auth", () => ({ requireUser: async () => ({ id: "subscriber" }) }));
vi.mock("@/lib/nodes", () => ({ authenticateNode: async () => ({ name: "pro-dns-ru", kind: "pro_dns" }) }));
vi.mock("@/lib/cert", () => ({ loadPublishedCert: readShared }));
vi.mock("@/lib/dedicated-cert", () => ({ loadDedicatedCert: vi.fn() }));
vi.mock("@/lib/db/client", async original => {
  const db = {
    select: () => db, from: () => db, where: () => db,
    limit: async () => [{ token: "sample" }],
  };
  return { ...(await original<typeof import("@/lib/db/client")>()), db: () => db };
});

const appleUrl = "/api/account/dns.mobileconfig";
const request = (query = "") => new Request("https://example.test" + appleUrl + query);
afterEach(() => {
  primary.backup = undefined;
  vi.unstubAllGlobals();
});

it("keeps the original connection when mirrors are unpublished", async () => {
  expect(proDns("sample", true)).toBeNull();
  expect((await profile(request("?route=backup"))).status).toBe(404);
  expect((await profile(request("?route=unknown"))).status).toBe(400);
  expect(await (await profile(request())).text()).toContain("https://pro.test/dns/sample");
});

it("selects the same backup for Android, desktop, Apple and the router", async () => {
  primary.backup = backup;
  vi.stubGlobal("localStorage", { getItem: () => "backup" });
  const dns = proDns("sample", true)!;
  expect(dns.dotHost).toBe("sample.ru.pro.test");
  expect(dns.dnsIp).toBe(backup.dns_ip);
  const markup = renderToStaticMarkup(createElement(DeviceSetup, {
    dns: proDns("sample", false)!, backup: dns, appleUrl,
  }));
  expect(markup).toContain(appleUrl + "?route=backup");
  expect(markup).toContain("https://ru.pro.test/dns/sample");
  expect(markup).not.toContain("https://pro.test/dns/sample");
  const xml = await (await profile(request("?route=backup"))).text();
  expect(xml).toContain(dns.dohUrl!);
  expect(xml).toContain(backup.dns_ip);
  expect(xml).not.toContain(primary.dns_ip);
  expect(xml).toContain("<string>test.pro.dns</string>");
});

it("never delivers the shared site key to the backup resolver", async () => {
  expect((await certificate(request())).status).toBe(403);
  expect(readShared).not.toHaveBeenCalled();
});
