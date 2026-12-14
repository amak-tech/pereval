import { beforeEach, expect, it, vi } from "vitest";
import { challengeVisible, ChallengeTimeout, Cloudflare } from "../cloudflare";

const lookup = vi.hoisted(() => vi.fn());
vi.mock("node:dns/promises", () => ({
  resolveTxt: (name: string) => lookup("local", name),
  Resolver: class {
    server = "";
    setServers(servers: string[]) { this.server = servers[0]!; }
    resolveTxt(name: string) { return lookup(this.server, name); }
  },
}));
const name = "_acme-challenge.example.org";
beforeEach(() => { lookup.mockReset(); });
it("accepts the expected challenge despite cached NXDOMAIN and a stale sibling TXT", async () => {
  lookup.mockRejectedValueOnce(Error("ENOTFOUND")).mockResolvedValueOnce([["other"]])
    .mockResolvedValueOnce([["other"], ["ex", "pected"]]);
  expect(await challengeVisible(name, "expected")).toBe(true);
  expect(lookup).toHaveBeenCalledWith("8.8.8.8", name);
});
it("does not accept a different TXT value or a lookup failure", async () => {
  lookup.mockResolvedValueOnce([["other"]]).mockRejectedValue(Error("timeout"));
  expect(await challengeVisible(name, "expected")).toBe(false);
});

it("reports the DNS-01 stage when no resolver sees the required value", async () => {
  vi.useFakeTimers({toFake: ["Date"]});
  try {
    const start = Date.now();
    const now = vi.spyOn(Date, "now").mockReturnValueOnce(start).mockReturnValue(start + 120001);
    try {
      await expect(new Cloudflare("test", "a".repeat(32)).waitForTxt("example.org", "value"))
        .rejects.toBeInstanceOf(ChallengeTimeout);
    } finally { now.mockRestore(); }
  } finally { vi.useRealTimers(); }
});
