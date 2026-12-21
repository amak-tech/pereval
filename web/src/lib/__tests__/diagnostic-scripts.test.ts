import { execFileSync, spawnSync } from "node:child_process";
import { describe, expect, it } from "vitest";
import { GET } from "@/app/api/check/script/route";
import { beaconQuery } from "@/lib/check-doh";

const wire = Buffer.from(beaconQuery("check.example.org", 123)).toString("hex");
const prefix = wire.slice(0, 4);
const question = wire.slice(24);
const good = prefix + "81800001000100000000" + question + "c00c000100010000003c0004c0000201";
const refused = prefix + "81850001000000000000" + question;
const cases = [
  [good, "free", "ok"],
  [good.slice(0, -2) + "02", "free", "wrong-ip"],
  [good.slice(0, -2), "free", "invalid"],
  ["abcd" + good.slice(4), "free", "invalid"],
  [good.replace("c00c", "c00d"), "free", "invalid"],
  [good.replace("8180", "8380"), "free", "invalid"],
  [refused, "free", "refused"],
  [refused, "pro", "pro-refused"],
  [refused, "pro-ru", "pro-refused"],
];

// Exercise both distributed wire parsers offline. No external DNS or uploads in CI.
describe("ответы на запрос маячка из скриптов", () => {
  it("Bash", async () => {
    const source = await (await GET(new Request("https://example.org/?os=linux"))).text();
    execFileSync("bash", ["-n"], { input: source });
    const parser = source.slice(source.indexOf("inspect_dns()"), source.indexOf("# Stop once"));
    const input = ["wire=" + wire, parser, ...cases.map(([hex, tier]) =>
      'inspect_dns ' + hex + ' 192.0.2.1 ' + tier + '; echo "$result"')].join("\n");
    expect(execFileSync("bash", [], { input, encoding: "utf8" }).trim().split(/\r?\n/)).toEqual(cases.map(c => c[2]));
  });

  it.skipIf(spawnSync("pwsh", ["-Version"]).status !== 0)("PowerShell", async () => {
    const source = await (await GET(new Request("https://example.org/?os=windows"))).text();
    const parser = source.slice(source.indexOf("function ConvertTo-Hex"), source.indexOf("function Read-Bytes"));
    const input = ["$wire = '" + wire + "'", parser, ...cases.map(([hex, tier]) =>
      "Test-DnsAnswer ([Convert]::FromHexString('" + hex + "')) '192.0.2.1' " + tier)].join("\n");
    const result = execFileSync("pwsh", ["-NoProfile", "-NonInteractive", "-Command", input], { encoding: "utf8" });
    expect(result.trim().split(/\r?\n/)).toEqual(cases.map(c => c[2]));
  });
});
