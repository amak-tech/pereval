import { expect, it, vi } from "vitest";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import AccountPage from "@/app/account/page";
import { DeviceSetup } from "@/components/account/DeviceSetup";

const query = vi.hoisted(() => vi.fn());
vi.mock("@/lib/db/client", () => ({ sql: () => query }));
vi.mock("@/lib/auth", () => ({ auth: async () => ({ user: { id: "user", email: "user@example.org" } }) }));
vi.mock("@/lib/admin", () => ({ isAdminEmail: () => false }));
vi.mock("@/components/account/AccountDashboard", () => ({ AccountDashboard: () => null }));
vi.mock("next/navigation", () => ({ redirect: (path: string) => { throw Error(path); } }));

it("opens Dedicated by default when a server is present", async () => {
  query.mockResolvedValueOnce([{}]);
  await expect(AccountPage({ searchParams: Promise.resolve({}) })).rejects.toThrow("/account/dedicated");
});
it("respects an explicit Pro link even with Dedicated", async () => {
  query.mockClear();
  const page = await AccountPage({ searchParams: Promise.resolve({ tab: "pro" }) });
  expect(page.props.active).toBe("pro");
  expect(query).not.toHaveBeenCalled();
});
it("opens Pro without a current Dedicated server", async () => {
  query.mockResolvedValueOnce([]);
  const page = await AccountPage({ searchParams: Promise.resolve({}) });
  expect(page.props.active).toBe("pro");
});
it("renders the selected profile's Apple link and DoH address, without Pro credentials", () => {
  const markup = renderToStaticMarkup(createElement(DeviceSetup, {
    profile: "Home",
    dns: { dohUrl: "https://test.example.org/dns/home" },
    appleUrl: "/api/account/dedicated/mobileconfig?id=home",
  }));
  expect(markup).toContain("https://test.example.org/dns/home");
  expect(markup).toContain("/api/account/dedicated/mobileconfig?id=home");
  expect(markup).not.toContain("/api/account/dns.mobileconfig");
  for (const label of ["Android", "Windows", "Роутер", "iPhone"]) expect(markup).toContain(label);
});
