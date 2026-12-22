import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { POST } from "@/app/api/check/switch/route";
import { GET as ping } from "@/app/api/check/ping/route";
import { requireUser } from "@/lib/auth";
import { catalog } from "@/lib/catalog";
import { checkProAccess } from "@/lib/check-pro-access";
import { env } from "@/lib/env";
import { HttpError } from "@/lib/http";
import { switchRoute } from "@/lib/proxy-switch-client";
import { switchReceipt } from "@/lib/proxy-switch";

vi.mock("@/lib/auth", () => ({ requireUser: vi.fn() }));
vi.mock("@/lib/check-pro-access", () => ({ checkProAccess: vi.fn() }));
vi.mock("@/lib/catalog", async original => {
  const lib = await original<typeof import("@/lib/catalog")>();
  const pro = lib.catalog.pro!;
  return { ...lib, catalog: { ...lib.catalog, pro: { ...pro, backup: { domain: "backup.example.org" } } } };
});

const worker = catalog.pro!.workers[0]!;
const pool = worker.pools[0]!;
const host = "check-s" + "e".repeat(24) + "-proxy." + new URL(catalog.meta.origin).hostname;
const user = { id: "subscriber", email: "test@example.org" };
const fetcher = vi.fn();
function post(data: object) {
  return POST(new Request(new URL("/api/check/switch", catalog.meta.origin), {
    method: "POST", body: JSON.stringify({ target: "pro", pool, ...data }),
    headers: { "X-Real-IP": "198.51.100.42", Origin: env().PUBLIC_ORIGIN },
  }));
}

describe("Pro proxy switching", () => {
  beforeEach(() => {
    vi.mocked(requireUser).mockResolvedValue(user);
    vi.mocked(checkProAccess).mockResolvedValue({ mode: "proxy", subscriptionStatus: "active" });
    vi.stubGlobal("fetch", fetcher.mockReset());
  });
  afterEach(() => vi.unstubAllGlobals());

  it("requires a session and active Pro access even for reset", async () => {
    vi.mocked(requireUser).mockRejectedValueOnce(new HttpError(401, "login"));
    expect((await post({ action: "prepare" })).status).toBe(401);
    vi.mocked(checkProAccess).mockResolvedValue({ mode: "plain", subscriptionStatus: "expired" });
    expect((await post({ action: "reset" })).status).toBe(403);
    expect((await post({ action: "prepare", user_id: "another" })).status).toBe(400);
    expect((await post({ action: "prepare", target: "dedicated" })).status).toBe(400);
    expect(fetcher).not.toHaveBeenCalled();
  });

  it("passes only the session user to the chosen resolver and verifies the Pro exit", async () => {
    const res = await ping(new Request("https://" + host + "/ping", {
      headers: { "X-Real-IP": worker.ip, "X-Probe-Host": host },
    }));
    const { receipt } = await res.json();
    expect(receipt).toMatch(/^[a-f0-9]{64}$/);
    const invalid = switchReceipt("free", host, worker.ip);
    expect((await post({ action: "apply", host, receipt: invalid })).status).toBe(409);
    fetcher.mockResolvedValueOnce(Response.json({ hosts: [host] }))
      .mockResolvedValueOnce(Response.json({ route: "192.0.2.2", ttl: 30, pinned: worker.ip, until: null }));
    expect((await post({ action: "prepare" })).status).toBe(200);
    expect(fetcher.mock.calls[0]![0]).toBe("https://" + catalog.pro!.domain + "/check-switch");
    const result = await post({ target: "pro-backup", action: "apply", host, receipt });
    expect(await result.json()).toMatchObject({ route: "192.0.2.2", pinned: worker.ip, until: null });
    const [url, init] = fetcher.mock.calls[1]!;
    expect(url).toBe("https://backup.example.org/check-switch");
    expect(JSON.parse(init.body)).toEqual({ action: "apply", host, user_id: user.id, pool, worker: worker.ip });
  });

  it("clears a permanent pin without requiring an expiry date", async () => {
    fetcher.mockResolvedValueOnce(Response.json({ route: worker.ip, pinned: null, until: null, ttl: 30 }));
    const result = await post({ action: "reset" });
    expect(await result.json()).toMatchObject({ pinned: null, until: null });
  });

  it("ignores Free probe responses and applies on the same backup DNS", async () => {
    const another = host.replace("eeee", "aaaa");
    fetcher.mockResolvedValueOnce(Response.json({ hosts: [host, another] }))
      .mockResolvedValueOnce(Response.json({ tier: "free", mode: "proxy", receipt: "other" }))
      .mockResolvedValueOnce(Response.json({ tier: "pro", mode: "proxy", receipt: "signed" }))
      .mockResolvedValueOnce(Response.json({ route: "192.0.2.2", ttl: 30, pinned: worker.ip, until: null }));
    expect((await switchRoute("pro-backup", pool, false)).pinned).toBe(worker.ip);
    expect(JSON.parse(fetcher.mock.calls[3]![1].body)).toEqual({
      target: "pro-backup", action: "apply", pool, host: another, receipt: "signed",
    });
  });
});
