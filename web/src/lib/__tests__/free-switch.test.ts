import { afterEach, describe, expect, it, vi } from "vitest";
import { POST } from "@/app/api/check/switch/route";
import { GET as ping } from "@/app/api/check/ping/route";
import { catalog } from "@/lib/catalog";
import { env } from "@/lib/env";
import { switchRoute } from "@/lib/proxy-switch-client";

const worker = catalog.free.workers[0]!;
const pool = worker.pools[0]!;
const ip = "198.51.100.42";
const origin = new URL(catalog.meta.origin);
const host = "check-s" + "a".repeat(24) + "-proxy." + origin.hostname;
const other = host.replace("aaaa", "bbbb");

function post(data: object, source = env().PUBLIC_ORIGIN) {
  return POST(new Request(new URL("/api/check/switch", origin), {
    method: "POST", body: JSON.stringify(data), headers: { "X-Real-IP": ip, Origin: source },
  }));
}

afterEach(() => vi.unstubAllGlobals());

describe("Free proxy switching", () => {
  it("only accepts same-origin requests, known pools and signed probe results", async () => {
    const fetcher = vi.fn();
    vi.stubGlobal("fetch", fetcher);
    expect((await post({ action: "prepare", pool }, "")).status).toBe(403);
    expect((await post({ action: "prepare", pool }, "https://untrusted.test")).status).toBe(403);
    expect((await post({ action: "prepare", pool: "__proto__" })).status).toBe(400);
    expect((await post({ action: "reset", pool, ip: "203.0.113.2" })).status).toBe(400);
    expect((await post({ action: "apply", pool, host, receipt: "0".repeat(64) })).status).toBe(409);
    expect(fetcher).not.toHaveBeenCalled();
  });

  it("binds a probe to its host and relay, derives the client IP on the server", async () => {
    const res = await ping(new Request("https://" + host + "/ping", {
      headers: { "X-Real-IP": worker.ip, "X-Probe-Host": host },
    }));
    const { receipt } = await res.json();
    expect(receipt).toMatch(/^[a-f0-9]{64}$/);
    const fetcher = vi.fn().mockResolvedValue(Response.json({ route: worker.ip, until: 123, ttl: 60 }));
    vi.stubGlobal("fetch", fetcher);
    expect((await post({ action: "apply", host: other, pool, receipt })).status).toBe(409);
    expect((await post({ action: "apply", host, pool, receipt })).status).toBe(200);
    expect(fetcher).toHaveBeenCalledTimes(1);
    const [url, init] = fetcher.mock.calls[0]!;
    expect(url).toBe("https://" + catalog.free.domain + "/check-switch");
    expect(JSON.parse(init.body)).toEqual({ action: "apply", host, pool, ip, worker: worker.ip });
  });

  it("rejects invalid probe destinations and handles a pool without alternatives", async () => {
    vi.stubGlobal("fetch", vi.fn()
      .mockResolvedValueOnce(Response.json({ hosts: [host + ".other.net"] }))
      .mockResolvedValueOnce(Response.json({}, { status: 409 })));
    expect((await post({ action: "prepare", pool })).status).toBe(503);
    expect((await post({ action: "prepare", pool })).status).toBe(409);
  });

  it("races probes from the browser and applies only the first successful Free response", async () => {
    const fetcher = vi.fn()
      .mockResolvedValueOnce(Response.json({ hosts: [host, other] }))
      .mockResolvedValueOnce(Response.json({ tier: "pro", mode: "proxy" }))
      .mockResolvedValueOnce(Response.json({ tier: "free", mode: "proxy", receipt: "signed" }))
      .mockResolvedValueOnce(Response.json({ route: worker.ip, ttl: 60, until: 123 }));
    vi.stubGlobal("fetch", fetcher);
    expect((await switchRoute("free", pool, false)).route).toBe(worker.ip);
    expect(fetcher.mock.calls[1]![0]).toBe("https://" + host + "/ping");
    expect(JSON.parse(fetcher.mock.calls[3]![1].body)).toEqual({ target: "free", pool, action: "apply", host: other, receipt: "signed" });
  });

  it("leaves the route untouched on failure and resets without probing", async () => {
    const fetcher = vi.fn()
      .mockResolvedValueOnce(Response.json({ hosts: [host] }))
      .mockRejectedValueOnce(new Error("timeout"))
      .mockResolvedValueOnce(Response.json({ route: worker.ip, ttl: 60, until: null }));
    vi.stubGlobal("fetch", fetcher);
    await expect(switchRoute("free", pool, false)).rejects.toThrow(/не ответили/);
    expect(fetcher).toHaveBeenCalledTimes(2);
    expect((await switchRoute("free", pool, true)).until).toBeNull();
    expect(JSON.parse(fetcher.mock.calls[2]![1].body)).toEqual({ target: "free", pool, action: "reset" });
  });
});
