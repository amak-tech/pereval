import acme from "acme-client";
import { env, isMock } from "@/lib/env";
import { sql } from "@/lib/db/client";
import { Cloudflare, serverHost } from "@/lib/cloudflare";
import { saveCertificate } from "@/lib/dedicated-cert";
import { enqueueAdminMail } from "@/lib/mail";

export async function issueCertificate(id: string, slug: string, dns = new Cloudflare()) {
  const e = env(),
    host = serverHost(slug);
  if (
    e.DEDICATED_ACCEPT_ACME_TERMS !== "1" ||

    !e.DEDICATED_ACME_KEY_B64
  )
    throw Error("ACME не настроен");
  const directoryUrl =
    e.DEDICATED_ACME_PRODUCTION === "1" ? acme.directory.letsencrypt.production : acme.directory.letsencrypt.staging;
  const client = new acme.Client({ directoryUrl, accountKey: Buffer.from(e.DEDICATED_ACME_KEY_B64, "base64") });
  const [key, csr] = await acme.crypto.createCsr({ commonName: host, altNames: [host, "*." + host] });
  const cleanup = new Map<string, () => Promise<void>>();
  async function remove(value: string) {
    const fn = cleanup.get(value);
    if (fn) {
      await fn();
      cleanup.delete(value);
    }
  }
  try {
    const chain = await client.auto({
      csr,
      email: e.DEDICATED_ACME_EMAIL || undefined,
      termsOfServiceAgreed: true,
      // waitForTxt checks the exact DNS-01 value. Avoid a second local-only
      // preflight on stale TXT answers. The CA still validates both challenges.
      skipChallengeVerification: true,
      challengePriority: ["dns-01"],
      challengeCreateFn: async (auth, ch, value) => {
        if (ch.type !== "dns-01" || auth.identifier.value.replace(/^\*\./, "") !== host) throw Error("Неожиданный challenge");
        cleanup.set(value, await dns.addChallenge(host, value));
        await dns.waitForTxt(host, value);
      },
      challengeRemoveFn: async (_a, _c, value) => remove(value),
    });
    await saveCertificate(id, slug, chain, key.toString());
  } finally {
    await Promise.all([...cleanup.keys()].map(remove));
  }
}

export async function renewCertificates() {
  if (isMock() || env().DEDICATED_AUTOMATION !== "1") return;
  const rows =
    await sql()`select d.id,d.slug,host(i.ip) ip from dedicated_servers d join dedicated_instances i on d.id=i.server_id
 left join dedicated_certificates c on c.server_id=d.id where d.status='ready' and i.status='ready'
 and not exists(select from dedicated_operations where server_id=d.id and kind in ('replace','issue_cert')
   and (status in ('queued','running','retry_wait') or (status='needs_attention' and dispatched_at is not null)))
 and (c.expires_at is null or c.expires_at<now()+interval '25 days') order by c.expires_at nulls first limit 5`;
  for (const row of rows) {
    try {
      const dns = new Cloudflare();
      await dns.sync(serverHost(row.slug), row.id, row.ip);
      await issueCertificate(row.id, row.slug, dns);
    } catch {
      await enqueueAdminMail("Dedicated · ошибка продления TLS", "Проверьте сервер " + row.slug + " и доступ к DNS.");
    }
  }
}
