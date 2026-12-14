import ssh from "ssh2";
const { Client, utils } = ssh;
import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { env } from "@/lib/env";
import { isPublicIPv4 } from "@/lib/ip";

const checkOS = '. /etc/os-release; test "$ID" = ubuntu && test "$VERSION_ID" = 24.04 || exit 1';
function key() {
  return Buffer.from(env().DEDICATED_SSH_KEY_B64, "base64");
}
export function publicKey() {
  const parsed = utils.parseKey(key());
  if (parsed instanceof Error || Array.isArray(parsed) || !parsed.isPrivateKey() || parsed.type !== "ssh-ed25519")
    throw Error("Нужен ключ Ed25519");
  return parsed.type + " " + parsed.getPublicSSH().toString("base64");
}

export async function installNode(ip: string, instance: string, secret: string, fingerprint: string) {
  const origin = new URL(env().PUBLIC_ORIGIN);
  if (!isPublicIPv4(ip) || origin.protocol !== "https:" || !/^[a-f0-9-]{36}$/.test(instance) || !/^[a-zA-Z0-9_-]+$/.test(secret))
    throw Error("Некорректный инстанс");
  const bundle = await readFile("src/generated/dedicated.tar.gz");
  const config = Buffer.from("CP_ORIGIN=" + origin.origin + "\nNODE_SECRET=" + secret + "\n").toString("base64");
  const commands = [
    "set -eu",
    checkOS,
    "umask 077",
    "d=$(mktemp -d)",
    'cd "$d"',
    "read -r config",
    "tar xzf -",
    "export DEBIAN_FRONTEND=noninteractive",
    "apt-get update -qq",
    "apt-get install -y -qq python3 nginx libnginx-mod-stream dnsmasq",
    "systemctl disable --now nginx",
    "install -d -m 0750 /etc/pereval",
    'printf %s "$config" | base64 -d > /etc/pereval/node.env',
    "printf '%s\\n' PRO_DNS_IP=" + ip + " DEDICATED_INSTANCE=" + instance + " > /etc/pereval/dedicated.env",
    "chmod 600 /etc/pereval/node.env /etc/pereval/dedicated.env",
    "sh install.sh",
  ].join("\n");
  await remote(ip, fingerprint, commands, Buffer.concat([Buffer.from(config + "\n"), bundle]));
}

type Pin = string | ((fingerprint: string) => Promise<void>);
async function remote(ip: string, pin: Pin, commands: string, input: Buffer, password?: string) {
  if (!isPublicIPv4(ip)) throw Error("Неизвестный адрес VPS");
  await new Promise<void>((resolve, reject) => {
    const client = new Client();
    let finished = false;
    const timer = setTimeout(() => finish(false), 240000);
    function finish(ok: boolean, reason = "closed") {
      if (finished) return;
      finished = true;
      clearTimeout(timer);
      client.end();
      if (ok) resolve();
      else reject(Error("Установка Dedicated не завершена: " + reason));
    }
    client
      .once("close", () => finish(false))
      .once("error", (err) => finish(false, (password ? "bootstrap " : "key ") + err.level))
      .once("ready", () => {
        client.exec(commands, (err, stream) => {
          if (err) return finish(false);
          stream.on("error", () => finish(false)).on("close", (code: number) => finish(code === 0, "exit " + code));
          stream.resume();
          stream.stderr.resume();
          stream.end(input);
        });
      })
      .connect({
        host: ip,
        port: 22,
        username: "root",
        privateKey: key(),
        password,
        authHandler: password ? ["publickey", "password"] : ["publickey"],
        readyTimeout: 15000,
        hostVerifier: (raw: Buffer, verify: (ok: boolean) => void) => {
          const actual = "SHA256:" + createHash("sha256").update(raw).digest("base64").replace(/=+$/, "");
          if (typeof pin === "string") verify(actual === pin);
          else
            void pin(actual).then(
              () => verify(true),
              () => verify(false),
            );
        },
      });
  });
}

export async function bootstrapSSH(ip: string, pin: Pin, password?: string, run = remote) {
  const hardening = await readFile("src/generated/disable-ssh-password.sh");
  let fingerprint = typeof pin === "string" ? pin : "";
  const verify =
    typeof pin === "string"
      ? pin
      : async (actual: string) => {
          await pin(actual);
          fingerprint = actual;
        };
  const add = [
    "set -eu",
    checkOS,
    "umask 077",
    "install -d -m 700 /root/.ssh",
    "file=/root/.ssh/authorized_keys",
    'touch "$file"',
    'chmod 600 "$file"',
    "read -r pub",
    `grep -qxF -- "$pub" "$file" || printf '\n%s\n' "$pub" >> "$file"`,
  ].join("\n");
  await run(ip, verify, add, Buffer.from(publicKey() + "\n"), password);
  if (!fingerprint) throw Error("Нет отпечатка SSH");
  // Separate connections: only a working key can execute the hardening script.
  await run(ip, fingerprint, "bash -s", hardening);
  await run(
    ip,
    fingerprint,
    `set -eu
/usr/sbin/sshd -t
settings=$(/usr/sbin/sshd -T)
echo "$settings" | grep -qx 'passwordauthentication no'
echo "$settings" | grep -qx 'kbdinteractiveauthentication no'`,
    Buffer.alloc(0),
  );
}
