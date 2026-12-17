import { once } from "node:events";
import { expect, it, vi } from "vitest";
import ssh from "ssh2";
import { bootstrapExternalSSH } from "@/jobs/dedicated-install";
import { externalAddressAllowed } from "../dedicated-external";
import { catalog } from "../catalog";

it("excludes private, reserved and cluster addresses", () => {
  for (const ip of [
    "::1",
    "127.0.0.1",
    "100.64.1.2",
    "10.0.0.1",
    "169.254.169.254",
    "192.0.2.1",
    "198.18.0.1",
    "203.0.113.7",
    catalog.free.dns_ip,
    ...catalog.free.workers.map((w) => w.ip),
    ...(catalog.pro?.workers.map((w) => w.ip) ?? []),
  ])
    expect(externalAddressAllowed(ip)).toBe(false);
});

it("uses the Free/Pro login keys and pins the SSH host before any changes", async () => {
  const pair = () => ssh.utils.generateKeyPairSync("ed25519").private;
  const host = pair(),
    free = pair(),
    pro = pair();
  const accepted = ssh.utils.parseKey(pro);
  if (accepted instanceof Error || Array.isArray(accepted)) throw Error("test key");
  const commands: string[] = [];
  // A loopback-only SSH server. Record commands without running anything.
  const server = new ssh.Server({ hostKeys: [host] }, (client) => {
    client.on("error", () => {});
    client.on("authentication", (ctx) => {
      if (ctx.method !== "publickey" || ctx.username !== "ubuntu" || !accepted.getPublicSSH().equals(ctx.key.data))
        return ctx.reject();
      if (ctx.signature && !accepted.verify(ctx.blob!, ctx.signature)) return ctx.reject();
      ctx.accept();
    });
    client.on("ready", () =>
      client.on("session", (accept) => {
        accept().on("exec", (start, _reject, info) => {
          commands.push(info.command);
          const channel = start();
          channel.on("end", () => {
            channel.exit(0);
            channel.end();
          });
          channel.resume();
        });
      }),
    );
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  if (typeof address !== "object" || !address) throw Error("no port");
  const connect = ssh.Client.prototype.connect;
  const spy = vi.spyOn(ssh.Client.prototype, "connect").mockImplementation(function (this: ssh.Client, opts) {
    return connect.call(this, { ...opts, host: "127.0.0.1", port: address.port });
  });
  try {
    vi.stubEnv("SUTTON_SSH_KEY_B64", Buffer.from(free).toString("base64"));
    vi.stubEnv("SUTTON_SSH_USER", "root");
    vi.stubEnv("PRO_SSH_KEY_B64", Buffer.from(pro).toString("base64"));
    vi.stubEnv("PRO_SSH_USER", "ubuntu");
    const pin = vi.fn(async () => {});
    await bootstrapExternalSSH("8.8.8.8", pin);
    expect(pin).toHaveBeenCalledTimes(1);
    expect(commands).toHaveLength(3);
    expect(commands[0]).toContain("sudo -n");
    expect(commands[0]).toContain("24.04");
    expect(commands[0]).toContain("8.8.8.8");
    expect(commands.join(" ")).not.toContain("PRIVATE KEY");
    await expect(bootstrapExternalSSH("8.8.8.8", "SHA256:wrong")).rejects.toThrow();
    expect(commands).toHaveLength(3);
  } finally {
    spy.mockRestore();
    vi.unstubAllEnvs();
    server.close();
  }
});
