import { X509Certificate, createPrivateKey } from "node:crypto";
import { and, eq, sql } from "drizzle-orm";
import { db, schema as s } from "./db/client";
import { parseCertificate } from "./cert";
import { sha256Hex } from "./crypto";
import { seal, unseal } from "./dedicated-access";
import { serverHost } from "./cloudflare";
import { HttpError } from "./http";

export function validatePair(host: string, fullchain: string, privkey: string) {
  const parsed = parseCertificate(fullchain);
  if (
    parsed.selfSigned ||
    parsed.notBefore.getTime() > Date.now() ||
    parsed.notAfter.getTime() < Date.now() + 86400000 ||
    parsed.names.length !== 2 ||
    ![host, "*." + host].every((n) => parsed.names.includes(n)) ||
    !new X509Certificate(fullchain).checkPrivateKey(createPrivateKey(privkey))
  )
    throw Error("Некорректная пара TLS Dedicated");
  return { ...parsed, fullchain, privkey, sha256: sha256Hex(fullchain) };
}

export async function saveCertificate(id: string, slug: string, fullchain: string, privkey: string) {
  const host = serverHost(slug);
  const pair = validatePair(host, fullchain, privkey);
  const fields = { fullchain, encryptedKey: seal("tls:" + id, host, privkey), expiresAt: pair.notAfter, appliedAt: null };
  await db().transaction(async (tx) => {
    await tx
      .insert(s.dedicatedCertificates)
      .values({ serverId: id, ...fields })
      .onConflictDoUpdate({ target: s.dedicatedCertificates.serverId, set: fields });
    await tx
      .update(s.dedicatedServers)
      .set({ configVersion: sql`config_version+1` })
      .where(eq(s.dedicatedServers.id, id));
  });
}

export async function loadDedicatedCert(node: typeof s.nodes.$inferSelect) {
  const n = s.nodes,
    i = s.dedicatedInstances,
    d = s.dedicatedServers,
    c = s.dedicatedCertificates;
  if (node.kind !== "dedicated" || !node.tenantUserId) throw new HttpError(403, "Нет привязки.");
  const [row] = await db()
    .select({ id: d.id, slug: d.slug, cert: c })
    .from(n)
    .innerJoin(i, eq(i.nodeId, n.id))
    .innerJoin(d, eq(i.serverId, d.id))
    .leftJoin(c, eq(c.serverId, d.id))
    .where(
      and(
        eq(n.id, node.id),
        eq(n.enabled, true),
        eq(n.secretHash, node.secretHash),
        eq(n.kind, "dedicated"),
        eq(n.tenantUserId, node.tenantUserId),
        eq(d.userId, node.tenantUserId),
        sql`${i.status} in ('installing','verifying','ready')`,
      ),
    );
  if (!row) throw new HttpError(403, "Нет действующей привязки.");
  if (!row.cert) return null;
  const host = serverHost(row.slug);
  return validatePair(host, row.cert.fullchain, unseal("tls:" + row.id, host, row.cert.encryptedKey));
}
