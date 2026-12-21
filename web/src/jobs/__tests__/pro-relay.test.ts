import { execFileSync } from "node:child_process";
import { once } from "node:events";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import https from "node:https";
import net from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import { matchesRelay, probeRelay, probeProRelays } from "../pro-relay";

const ip = "127.0.0.1";
const host = "check-test-proxy.example.org";
const beacon = { pereval: true, mode: "proxy", tier: "pro", nodeIp: ip };

it("принимает только подтверждённый выход через указанный Pro-воркер", () => {
  expect(matchesRelay(JSON.stringify(beacon), "pro", ip)).toBe(true);
  for (const change of [{ tier: "free" }, { tier: "dedicated" }, { mode: "plain" }, { pereval: false }, { nodeIp: "192.0.2.1" }]) {
    expect(matchesRelay(JSON.stringify({ ...beacon, ...change }), "pro", ip)).toBe(false);
  }
  expect(matchesRelay("ok", "pro", ip)).toBe(false);
});

it("не пытается подтвердить регистрацию вне каталога", async () => {
  const result = await probeProRelays({ tier: "pro", kind: "worker", ip, name: "test",
    pools: [], weight: 1, probeHost: "", probeTcp443: false });
  expect(result).toMatchObject([{ ok: null, stage: "config" }]);
});

async function listen(server: net.Server) {
  server.listen(0, ip);
  await once(server, "listening");
  return (server.address() as net.AddressInfo).port;
}

it("проходит через TCP-реле до HTTPS-маячка и проверяет SNI, сертификат, Host, HTTP и тело", async () => {
  const dir = mkdtempSync(join(tmpdir(), "pro-relay-"));
  let origin: https.Server | undefined;
  let relay: net.Server | undefined;
  try {
    writeFileSync(join(dir, "test.cnf"), [
      "[req]", "distinguished_name=dn", "x509_extensions=ext", "[dn]", "[ext]", "subjectAltName=DNS:" + host,
    ].join("\n"));
    execFileSync("openssl", ["req", "-x509", "-newkey", "rsa:2048", "-nodes", "-days", "1",
      "-config", "test.cnf", "-subj", "/CN=" + host, "-keyout", "key", "-out", "cert"], { cwd: dir, stdio: "ignore" });
    const ca = readFileSync(join(dir, "cert"), "utf8");
    let status = 200, body = JSON.stringify(beacon);
    let received: unknown;
    origin = https.createServer({ key: readFileSync(join(dir, "key")), cert: ca }, (req, res) => {
      received = [req.method, req.url, req.headers.host, Reflect.get(req.socket, "servername")];
      if (!status) return;
      res.writeHead(status, { "Content-Type": "application/json" });
      res.end(body);
    });
    const upstream = await listen(origin);
    relay = net.createServer(client => {
      const remote = net.connect(upstream, ip);
      client.on("error", () => remote.destroy()).on("close", () => remote.destroy());
      remote.on("error", () => client.destroy()).on("close", () => client.destroy());
      client.pipe(remote).pipe(client);
    });
    const port = await listen(relay);
    const check = () => probeRelay(ip, "test", host, { port, ca });
    expect(await check()).toMatchObject({ ok: true, stage: "beacon", latencyMs: expect.any(Number) });
    expect(received).toEqual(["GET", "/ping", host, host]);
    expect(await probeRelay(ip, "test", host, { port })).toMatchObject({ ok: false, stage: "tls" });
    expect(await probeRelay(ip, "test", "wrong.example.org", { port, ca })).toMatchObject({ ok: false, stage: "tls" });
    const dedicated = () => probeRelay(ip, "Dedicated", host, { port, ca, tier: "dedicated" });
    expect(await dedicated()).toMatchObject({ ok: false, stage: "beacon" });
    body = JSON.stringify({ ...beacon, tier: "dedicated" });
    expect(await dedicated()).toMatchObject({ ok: true, stage: "beacon" });
    body = JSON.stringify({ ...beacon, nodeIp: "192.0.2.1" });
    expect(await check()).toMatchObject({ ok: false, stage: "beacon" });
    expect(await probeRelay(ip, "test", host, { port, ca, expectedIp: "192.0.2.1" })).toMatchObject({ ok: true });
    body = "x".repeat(4097);
    expect(await check()).toMatchObject({ ok: false, stage: "http" });
    status = 302;
    expect(await check()).toMatchObject({ ok: false, error: "HTTP 302" });
    status = 0;
    expect(await probeRelay(ip, "test", host, { port, ca, timeoutMs: 250 })).toMatchObject({ ok: false, error: "Таймаут HTTPS" });
  } finally {
    relay?.close();
    origin?.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
