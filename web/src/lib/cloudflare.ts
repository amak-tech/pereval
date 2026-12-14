import { isIPv4 } from "node:net";
import { Resolver, resolveTxt } from "node:dns/promises";
import { setTimeout as delay } from "node:timers/promises";
import { z } from "zod";
import { env } from "./env";
import { family } from "./dedicated-access";

const record = z.object({
  id: z.string().min(1),
  name: z.string(),
  type: z.string(),
  content: z.string(),
  comment: z.string().nullish(),
  proxied: z.boolean().optional(),
});

export function serverHost(slug: string, zone = family.domain) {
  if (!zone || !/^[a-z0-9][a-z0-9-]{0,60}[a-z0-9]$/.test(slug)) throw Error("Не задан домен Dedicated или неверный slug");
  return slug + "." + zone;
}

// Docker's DNS can cache a negative answer longer than the ACME polling window.
// Two parallel DNS-01 authorizations share the name but require different values.
export async function challengeVisible(name: string, expected: string) {
  const lookups = [resolveTxt(name)];
  for (const server of ["1.1.1.1", "8.8.8.8"]) {
    const resolver = new Resolver({ timeout: 1800, tries: 1 });
    resolver.setServers([server]);
    lookups.push(resolver.resolveTxt(name));
  }
  try {
    return await Promise.any(lookups.map(async lookup => {
      const records = await lookup;
      if (!records.some(parts => parts.join("") === expected)) throw Error("TXT pending");
      return true;
    }));
  } catch {
    return false;
  }
}

export class ChallengeTimeout extends Error {
  constructor() {
    super("Для выпуска TLS не удалось подтвердить TXT-запись DNS-01 за 120 секунд");
  }
}

export class Cloudflare {
  private readonly base: string;
  constructor(
    private readonly token = env().CF_DNS_TOKEN,
    zoneId = env().CF_ZONE_ID,
    private readonly request = fetch,
  ) {
    if (!token || !/^[a-f0-9]{32}$/i.test(zoneId)) throw Error("Cloudflare не настроен");
    this.base = "https://api.cloudflare.com/client/v4/zones/" + zoneId + "/dns_records";
  }
  private async call(method: string, path: string, body?: object) {
    const res = await this.request(this.base + path, {
      method,
      redirect: "error",
      signal: AbortSignal.timeout(15000),
      headers: { Authorization: "Bearer " + this.token, "Content-Type": "application/json" },
      body: body && JSON.stringify(body),
    });
    if (!res.ok) throw Error("Cloudflare " + method + " HTTP " + res.status);
    const payload = z
      .object({ success: z.literal(true), result: z.unknown(), result_info: z.object({ total_pages: z.number() }).optional() })
      .parse(await res.json());
    if ((payload.result_info?.total_pages ?? 1) > 1) throw Error("Слишком много записей с одним именем");
    return payload.result;
  }
  private async records(name: string, type: string) {
    const params = new URLSearchParams({ name, type, per_page: "100" });
    return record
      .array()
      .parse(await this.call("GET", "?" + params))
      .filter((r) => r.name === name && r.type === type);
  }
  async sync(host: string, id: string, ip: string, remove = false) {
    if (!isIPv4(ip)) throw Error("Ожидается IPv4");
    const comment = "pereval:" + id;
    for (const name of [host, "*." + host]) {
      const existing = await this.records(name, "A");
      if (existing.length > 1 || existing.some((r) => r.comment !== comment)) throw Error("DNS-имя занято другой записью");
      const current = existing[0];
      const body = { type: "A", name, content: ip, proxied: false, ttl: 120, comment };
      if (remove) {
        if (current && current.content === ip) await this.call("DELETE", "/" + current.id);
      } else if (!current) await this.call("POST", "", body);
      else if (current.content !== ip || current.proxied) await this.call("PUT", "/" + current.id, body);
    }
  }
  async addChallenge(host: string, value: string) {
    const name = "_acme-challenge." + host;
    const created = record.parse(
      await this.call("POST", "", { type: "TXT", name, content: value, ttl: 120, comment: "pereval:acme" }),
    );
    return async () => {
      await this.call("DELETE", "/" + created.id);
    };
  }
  async waitForTxt(host: string, value: string) {
    const deadline = Date.now() + 120000;
    while (Date.now() < deadline) {
      if (await challengeVisible("_acme-challenge." + host, value)) return;
      await delay(3000);
    }
    throw new ChallengeTimeout();
  }
}
