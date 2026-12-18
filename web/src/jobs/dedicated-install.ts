import ssh from "ssh2";
const { Client, utils } = ssh;
import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { env } from "@/lib/env";
import { externalAddressAllowed } from "@/lib/dedicated-external";
import { Review } from "./dedicated-replacement";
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

export async function installNode(ip: string, instance: string, secret: string, fingerprint: string, external = false) {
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
  const input = Buffer.concat([Buffer.from(config + "\n"), bundle]);
  if (external) await externalRemote(ip, fingerprint, commands, input);
  else await remote(ip, fingerprint, commands, input);
}

type Pin = string | ((fingerprint: string) => Promise<void>);

export async function upgradeDedicated6(ip: string, instance: string, pin: string, external: boolean) {
  if (!isPublicIPv4(ip) || !/^[a-f0-9-]{36}$/.test(instance) || !/^SHA256:[A-Za-z0-9+/]{43}$/.test(pin))
    throw Error("Проверьте адрес, экземпляр и отпечаток SSH Dedicated.");
  const bundle = await readFile("src/generated/dedicated.tar.gz");
  const commands = [
    "set -eu",
    checkOS,
    "umask 077",
    "d=$(mktemp -d)",
    'trap \'rm -r -- "$d"\' EXIT',
    'cd "$d"',
    "tar xzf -",
    "sh upgrade.sh " + instance + " " + ip,
  ].join("\n");
  if (external) await externalRemote(ip, pin, commands, bundle);
  else await remote(ip, pin, commands, bundle);
}

type Identity = { username: string; privateKey: Buffer };
class AuthError extends Error {}
async function remote(ip: string, pin: Pin, commands: string, input: Buffer, password?: string, identity?: Identity) {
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
      else if (identity && reason === "key client-authentication") reject(new AuthError());
      else reject(Error("Установка Dedicated не завершена: " + reason));
    }
    client
      .once("close", () => finish(false))
      .once("error", (err) => finish(false, (password ? "bootstrap " : "key ") + err.level))
      .once("ready", () => {
        const command =
          identity && identity.username !== "root"
            ? "sudo -n /bin/bash -c '" + commands.replaceAll("'", "'\\''") + "'"
            : commands;
        client.exec(command, (err, stream) => {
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
        username: identity?.username ?? "root",
        privateKey: identity?.privateKey ?? key(),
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

async function externalRemote(ip: string, pin: Pin, commands: string, input: Buffer) {
  if (!externalAddressAllowed(ip)) throw new Review("Адрес недоступен для внешнего VPS.");
  const identities: Identity[] = [];
  for (const role of ["SUTTON", "PRO"]) {
    const username = process.env[role + "_SSH_USER"] || "root";
    const privateKey = Buffer.from(process.env[role + "_SSH_KEY_B64"] ?? "", "base64");
    if (!privateKey.length || identities.some((i) => i.username === username && i.privateKey.equals(privateKey))) continue;
    const parsed = utils.parseKey(privateKey);
    if (!(parsed instanceof Error) && !Array.isArray(parsed) && parsed.isPrivateKey()) identities.push({ username, privateKey });
  }
  if (!identities.length) throw new Review("На CP не настроены ключи SSH для Free и Pro.");
  for (const identity of identities) {
    try {
      await remote(ip, pin, commands, input, undefined, identity);
      return;
    } catch (error) {
      if (!(error instanceof AuthError)) throw error;
    }
  }
  throw new Review("SSH отклонил ключи Free и Pro. Проверьте пользователя и authorized_keys.");
}

export async function bootstrapExternalSSH(ip: string, pin: Pin, run = externalRemote) {
  if (!externalAddressAllowed(ip)) throw new Review("Укажите отдельный публичный IPv4.");
  const hardening = await readFile("src/generated/disable-ssh-password.sh");
  let fingerprint = typeof pin === "string" ? pin : "";
  const verify: Pin =
    typeof pin === "string"
      ? pin
      : async (actual) => {
          if (fingerprint && actual !== fingerprint) throw new Error("Изменился ключ хоста");
          if (!fingerprint) await pin(actual);
          fingerprint = actual;
        };
  const check = [
    "set -eu",
    checkOS,
    'test "$(id -u)" = 0',
    "test ! -e /opt/pereval && test ! -e /opt/pereval-dedicated && test ! -e /etc/pereval/node.env || exit 1",
    "ip -4 -o address show | awk '{print $4}' | cut -d/ -f1 | grep -Fxq " + ip,
    "sockets=$(ss -H -lnut)",
    String.raw`if printf '%s\n' "$sockets" | awk '{print $5}' | grep -Ev '^(127\.|\[::1\])' | grep -Eq ':(53|80|443|853|9339)$'; then exit 1; fi`,
  ].join("\n");
  try {
    await run(ip, verify, check, Buffer.alloc(0));
    if (!fingerprint) throw Error("Нет отпечатка SSH");
    await run(ip, fingerprint, "bash -s", hardening);
    await run(ip, fingerprint, verifyHardening, Buffer.alloc(0));
  } catch (e) {
    if (e instanceof Review) throw e;
    throw new Review("Проверьте SSH, ключ хоста, sudo, Ubuntu 24.04, назначение IP и свободные порты 53/80/443/853/9339.");
  }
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
  await run(ip, fingerprint, verifyHardening, Buffer.alloc(0));
}

const verifyHardening = `set -eu
/usr/sbin/sshd -t
settings=$(/usr/sbin/sshd -T)
echo "$settings" | grep -qx 'passwordauthentication no'
echo "$settings" | grep -qx 'kbdinteractiveauthentication no'`;
