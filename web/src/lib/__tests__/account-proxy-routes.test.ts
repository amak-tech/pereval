import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { expect, it, vi } from "vitest";
import { ProxyRouteList } from "@/components/check/ProxyRoutes";

vi.mock("@/lib/catalog", async original => {
  const lib = await original<typeof import("@/lib/catalog")>();
  const workers = ["east", "west"].map(region => ({ region, pools: ["test"] }));
  return { ...lib, catalog: { ...lib.catalog, pro: { workers, regions: { east: { name: "Восток" } } } } };
});

function render(region: string | null, assigned = false, inAccount = true) {
  return renderToStaticMarkup(createElement(ProxyRouteList, {
    inAccount, region, pending: false, notice: null, switching: null, onSwitch: vi.fn(),
    switchTarget: "pro-backup", switches: assigned ? { test: "192.0.2.7" } : {},
    routes: [
      { tier: "pro", pool: "test", backup: true, expected: "192.0.2.8", categories: ["Категория"] },
      { tier: "free", pool: "test", categories: [] },
    ],
  }));
}

it("offers one Pro switch in automatic mode and reset only after assignment", () => {
  const auto = render(null);
  expect(auto.match(/Подобрать другой сервер/g)).toHaveLength(1);
  expect(auto).not.toContain("Вернуть автоматический выбор");
  expect(render(null, true).match(/Вернуть автоматический выбор/g)).toHaveLength(1);
});

it("keeps reset available in a single-worker region and points to the adjacent selector", () => {
  const account = render("east", true);
  expect(account).not.toContain("Подобрать другой сервер");
  expect(account).toContain("Вернуть автоматический выбор");
  expect(account).toContain("Выберите другой регион или «Авто» выше.");
  expect(account).not.toContain('href="/account');
  expect(render("east", false, false)).toContain('href="/account?tab=pro#reg-h"');
});

it("shows a permanent Pro exit separately from the temporary fallback on both pages", () => {
  for (const inAccount of [false, true]) {
    const markup = render(null, true, inAccount);
    expect(markup).toContain("Закреплён бессрочно");
    expect(markup).toContain("192.0.2.7");
    expect(markup).toContain("192.0.2.8");
    expect(markup).toContain("Привязка сохранена");
    expect(markup).not.toContain("7 дней");
    expect(markup).not.toContain("действует до");
  }
});
