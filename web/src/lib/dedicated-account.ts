import { and, eq, inArray, isNull, isNotNull, desc, sql } from "drizzle-orm";
import { z } from "zod";
import { db, schema as s } from "./db/client";
import { catalog } from "./catalog";
import { generateAccessToken, generateSecret, hashSecret } from "./crypto";
import { family, plan, host, customHost, invalid, overlaps, seal, unseal, queueServer, type Tx } from "./dedicated-access";
import { HttpError } from "./http";
import { env } from "./env";
import { isPublicIPv4 } from "./ip";
import { resolveDdnsHostname } from "./ddns";
import { parents } from "./domain-list";

const limits = family.limits;
const label = z
  .string()
  .trim()
  .min(1)
  .max(60)
  .regex(/^[^\p{Cc}]+$/u);
const id = z.string().min(1).max(64);
const domain = z.string().trim().min(1).max(253);
export const accountAction = z.discriminatedUnion("action", [
  z.object({ action: z.literal("create"), location: id }),
  z.object({ action: z.literal("reboot") }),
  z.object({ action: z.literal("resync") }),
  z.object({ action: z.literal("profiles.add"), label }),
  z.object({ action: z.literal("profiles.rename"), id, label }),
  z.object({ action: z.literal("profiles.rotate"), id }),
  z.object({ action: z.literal("profiles.revoke"), id }),
  z.object({
    action: z.literal("ips.add"),
    kind: z.enum(["static", "ddns_host", "ddns_push"]),
    value: z.string().trim().max(253),
  }),
  z.object({ action: z.literal("ips.remove"), id }),
  z.object({
    action: z.literal("services.save"),
    id: id.optional(),
    name: label,
    domains: z.array(domain).min(1).max(limits.max_custom_domains),
  }),
  z.object({ action: z.literal("services.toggle"), id, enabled: z.boolean() }),
  z.object({ action: z.literal("services.delete"), id }),
  z.object({ action: z.literal("categories.toggle"), id, enabled: z.boolean() }),
  z.object({ action: z.literal("exclusions.add"), domain }),
  z.object({ action: z.literal("exclusions.remove"), domain }),
]);
export type Action = z.infer<typeof accountAction>;

async function access(tx: Tx, userId: string) {
  const [sub] = await tx
    .select({ end: s.subscriptions.periodEnd })
    .from(s.subscriptions)
    .where(
      and(
        eq(s.subscriptions.userId, userId),
        eq(s.subscriptions.plan, plan),
        isNotNull(s.subscriptions.periodEnd),
        inArray(s.subscriptions.status, ["active", "cancelled"]),
      ),
    )
    .orderBy(desc(s.subscriptions.periodEnd))
    .limit(1);
  return sub?.end && sub.end.getTime() > Date.now() ? sub.end.toISOString() : null;
}

async function services(tx: Tx, serverId: string) {
  const rows = await tx.select().from(s.dedicatedCustomServices).where(eq(s.dedicatedCustomServices.serverId, serverId));
  const domains = rows.length
    ? await tx
        .select()
        .from(s.dedicatedCustomDomains)
        .where(
          inArray(
            s.dedicatedCustomDomains.serviceId,
            rows.map((r) => r.id),
          ),
        )
    : [];
  return rows.map((r) => ({ ...r, domains: domains.filter((d) => d.serviceId === r.id) }));
}

async function checkAllowed(tx: Tx, domains: string[]) {
  const sources = await tx
    .select()
    .from(s.domainBlocklistSources)
    .where(sql`version > 0`);
  if (!["rkn", "mininform"].every((k) => sources.some((r) => r.id === k)))
    throw new HttpError(409, "Добавление доменов откроется после загрузки обоих реестров.");
  const entries = s.domainBlocklistEntries,
    imports = s.domainBlocklistImports,
    source = s.domainBlocklistSources;
  const [blocked] = await tx
    .select({ domain: entries.domain })
    .from(entries)
    .innerJoin(imports, eq(entries.importId, imports.id))
    .innerJoin(source, and(eq(source.id, imports.sourceId), eq(source.version, imports.publishedVersion)))
    .where(inArray(entries.domain, [...new Set(domains.flatMap(parents))]))
    .limit(1);
  if (blocked) throw new HttpError(400, "Домен ограничен правилами сервиса — " + blocked.domain);
}

export async function dedicatedAccount(userId: string) {
  return db().transaction(
    async (tx) => {
      const [server] = await tx.select().from(s.dedicatedServers).where(eq(s.dedicatedServers.userId, userId));
      if (!server) return null;
      const until = await access(tx, userId);
      const [step] =
        server.status === "provisioning"
          ? await tx
              .select({ status: s.dedicatedInstances.status })
              .from(s.dedicatedInstances)
              .where(and(eq(s.dedicatedInstances.serverId, server.id), sql`status not in ('deleted','released')`))
              .limit(1)
          : [];
      const [instance] = await tx
        .select({ ip: s.dedicatedInstances.ip, health: s.nodes.lastHealth, lastSeen: s.nodes.lastSeenAt })
        .from(s.dedicatedInstances)
        .innerJoin(s.nodes, eq(s.nodes.id, s.dedicatedInstances.nodeId))
        .where(
          and(
            eq(s.dedicatedInstances.serverId, server.id),
            eq(s.nodes.tenantUserId, userId),
            eq(s.nodes.enabled, true),
            eq(s.nodes.kind, "dedicated"),
            eq(s.dedicatedInstances.status, "ready"),
          ),
        )
        .orderBy(desc(s.dedicatedInstances.createdAt))
        .limit(1);
      const health = instance?.health as { state?: string; configVersion?: number } | null;
      const ips = await tx
        .select({
          id: s.dedicatedIpBindings.id,
          kind: s.dedicatedIpBindings.kind,
          ip: s.dedicatedIpBindings.ip,
          hostname: s.dedicatedIpBindings.hostname,
          createdAt: s.dedicatedIpBindings.createdAt,
          resolvedAt: s.dedicatedIpBindings.resolvedAt,
        })
        .from(s.dedicatedIpBindings)
        .where(eq(s.dedicatedIpBindings.serverId, server.id))
        .orderBy(s.dedicatedIpBindings.createdAt);
      const profiles = await tx
        .select({
          id: s.dedicatedProfiles.id,
          label: s.dedicatedProfiles.label,
          lastSeen: s.dedicatedProfiles.lastSeenAt,
          createdAt: s.dedicatedProfiles.createdAt,
          previousUntil: s.dedicatedProfiles.previousUntil,
        })
        .from(s.dedicatedProfiles)
        .where(and(eq(s.dedicatedProfiles.serverId, server.id), isNull(s.dedicatedProfiles.revokedAt)))
        .orderBy(s.dedicatedProfiles.createdAt);
      const exclusions = await tx.select().from(s.dedicatedExclusions).where(eq(s.dedicatedExclusions.serverId, server.id));
      const [cert] = await tx
        .select({ id: s.dedicatedCertificates.serverId })
        .from(s.dedicatedCertificates)
        .where(and(eq(s.dedicatedCertificates.serverId, server.id), sql`expires_at > now() and applied_at is not null`));
      return {
        until,
        ddnsUrl: new URL("/nic/update", catalog.meta.origin).toString(),
        phase: step?.status ?? "ordering",
        status: server.status,
        location: server.location,
        ip: instance?.ip?.split("/")[0] ?? null,
        lastSeen: instance?.lastSeen?.toISOString(),
        sync: health?.configVersion === server.configVersion ? health.state : "pending",
        domain: family.domain ? server.slug + "." + family.domain : null,
        secureReady: !!(until && instance && cert && family.domain && server.status === "ready"),
        profiles,
        ips,
        services: await services(tx, server.id),
        exclusions: exclusions.map((e) => e.domain),
        categories: catalog.categories.map((c) => ({
          id: c.id,
          name: c.name,
          enabled: !server.disabledCategories.includes(c.id),
        })),
      };
    },
    { isolationLevel: "repeatable read", accessMode: "read only" },
  );
}

export async function connection(userId: string, profileId: string) {
  const account = await dedicatedAccount(userId);
  if (!account?.secureReady || !account.domain || !account.ip) throw new HttpError(409, "Зашифрованный DNS ещё не настроен.");
  const [profile] = await db()
    .select({ p: s.dedicatedProfiles })
    .from(s.dedicatedProfiles)
    .innerJoin(s.dedicatedServers, eq(s.dedicatedServers.id, s.dedicatedProfiles.serverId))
    .where(
      and(eq(s.dedicatedServers.userId, userId), eq(s.dedicatedProfiles.id, profileId), isNull(s.dedicatedProfiles.revokedAt)),
    );
  if (!profile) throw new HttpError(404, "Профиль не найден.");
  const p = profile.p;
  const token = unseal(p.serverId, p.id, p.encryptedToken);
  return {
    label: p.label,
    domain: account.domain,
    ip: account.ip,
    doh: "https://" + account.domain + "/dns/" + token,
    dot: token + "." + account.domain,
  };
}

export async function mutateDedicated(userId: string, input: Action) {
  return db().transaction(async (tx) => {
    const [server] = await tx.select().from(s.dedicatedServers).where(eq(s.dedicatedServers.userId, userId)).for("update");
    if (!server || !(await access(tx, userId))) throw new HttpError(403, "Нет действующей подписки Dedicated.");
    if (server.status === "suspended" && input.action !== "profiles.revoke" && input.action !== "ips.remove") {
      throw new HttpError(409, "Управление временно приостановлено.");
    }
    const serverId = server.id;
    const missing = () => {
      throw new HttpError(404, "Запись не найдена.");
    };
    const quota = () => {
      throw new HttpError(409, "Достигнут лимит тарифа.");
    };
    const result: { login?: string; key?: string } = {};
    const p = s.dedicatedProfiles,
      bindings = s.dedicatedIpBindings,
      custom = s.dedicatedCustomServices;
    switch (input.action) {
      case "create":
        await queueServer(tx, server, input.location);
        break;
      case "reboot": {
        if (server.status !== "ready") return invalid("Сервер ещё не готов.");
        const [instance] =
          await tx.execute(sql`select id from dedicated_instances where server_id=${serverId} and status='ready' and provider_id is not null
          and not exists(select from dedicated_operations where server_id=${serverId} and kind='replace' and status not in ('succeeded','cancelled'))
          and not exists(select from dedicated_operations where server_id=${serverId} and kind='reboot' and (
            status not in ('succeeded','cancelled') or ((status<>'cancelled' or dispatched_at is not null)
            and greatest(created_at,dispatched_at)>now()-interval '5 minutes')))`);
        if (!instance) throw new HttpError(409, "Перезагрузка уже запрошена или идёт замена сервера. Если проблема сохраняется, обратитесь в поддержку.");
        await tx
          .insert(s.dedicatedOperations)
          .values({ serverId, instanceId: String(instance.id), kind: "reboot", idempotencyKey: "reboot:" + crypto.randomUUID() });
        await tx.insert(s.auditLog).values({ userId, action: "dedicated.reboot", details: { serverId } });
        break;
      }
      case "resync":
        if (server.status !== "ready") return invalid("Сервер ещё не готов.");
        if (server.lastResyncAt && Date.now() - server.lastResyncAt.getTime() < 300000)
          throw new HttpError(429, "Повторная синхронизация доступна раз в 5 минут.");
        await tx
          .update(s.dedicatedServers)
          .set({ lastResyncAt: new Date(), configVersion: server.configVersion + 1 })
          .where(eq(s.dedicatedServers.id, serverId));
        break;
      case "profiles.add": {
        const count = await tx.$count(p, and(eq(p.serverId, serverId), isNull(p.revokedAt)));
        if (count >= limits.max_profiles) quota();
        const id = crypto.randomUUID(),
          token = generateAccessToken();
        await tx
          .insert(p)
          .values({ id, serverId, label: input.label, tokenHash: hashSecret(token), encryptedToken: seal(serverId, id, token) });
        break;
      }
      case "profiles.rename":
      case "profiles.rotate":
      case "profiles.revoke": {
        const where = and(eq(p.serverId, serverId), eq(p.id, input.id), isNull(p.revokedAt));
        const [old] = await tx.select().from(p).where(where);
        if (!old) return missing();
        if (input.action === "profiles.rename") await tx.update(p).set({ label: input.label }).where(where);
        else if (input.action === "profiles.revoke")
          await tx
            .update(p)
            .set({ revokedAt: new Date(), previousHash: null, previousUntil: null, encryptedToken: "" })
            .where(where);
        else {
          const token = generateAccessToken();
          await tx
            .update(p)
            .set({
              previousHash: old.tokenHash,
              previousUntil: new Date(Date.now() + env().TOKEN_ROTATION_GRACE_HOURS * 3600000),
              tokenHash: hashSecret(token),
              encryptedToken: seal(serverId, input.id, token),
            })
            .where(where);
        }
        break;
      }
      case "ips.add": {
        if ((await tx.$count(bindings, eq(bindings.serverId, serverId))) >= limits.max_bound_ips) quota();
        const hostname = input.kind === "ddns_host" ? host(input.value) : null;
        const ip = hostname ? await resolveDdnsHostname(hostname) : input.value || null;
        if ((!ip && input.kind !== "ddns_push") || (ip && !isPublicIPv4(ip)))
          return invalid("Нужен публичный IPv4 или DDNS-имя с A-записью.");
        const key = input.kind === "ddns_push" ? generateSecret() : null;
        const id = crypto.randomUUID();
        const rows = await tx
          .insert(bindings)
          .values({
            id,
            serverId,
            ip,
            hostname,
            kind: input.kind,
            pushHash: key ? hashSecret(key) : null,
            resolvedAt: ip ? new Date() : null,
          })
          .onConflictDoNothing()
          .returning({ id: bindings.id });
        if (!rows.length) return invalid("Этот IP уже привязан.");
        if (key) {
          result.login = "ded-" + id;
          result.key = key;
        }
        break;
      }
      case "ips.remove":
        if (
          !(
            await tx
              .delete(bindings)
              .where(and(eq(bindings.serverId, serverId), eq(bindings.id, input.id)))
              .returning()
          ).length
        )
          missing();
        break;
      case "services.save": {
        const all = await services(tx, serverId);
        if (input.id && !all.some((c) => c.id === input.id)) missing();
        if (!input.id && all.length >= limits.max_custom_services) quota();
        const domains = [...new Set(input.domains.map(customHost))];
        const existing = all.filter((c) => c.id !== input.id).flatMap((c) => c.domains.map((d) => d.domain));
        if (domains.length + existing.length > limits.max_custom_domains) quota();
        if (domains.some((d, i) => [...existing, ...domains.slice(0, i)].some((n) => overlaps(d, n))))
          return invalid("Домены пересекаются с уже добавленными.");
        await checkAllowed(tx, domains);
        const serviceId = input.id ?? crypto.randomUUID();
        if (input.id) {
          await tx
            .update(custom)
            .set({ name: input.name })
            .where(and(eq(custom.id, serviceId), eq(custom.serverId, serverId)));
          await tx.delete(s.dedicatedCustomDomains).where(eq(s.dedicatedCustomDomains.serviceId, serviceId));
        } else await tx.insert(custom).values({ id: serviceId, serverId, name: input.name });
        await tx.insert(s.dedicatedCustomDomains).values(domains.map((domain) => ({ domain, serviceId })));
        break;
      }
      case "services.toggle":
      case "services.delete": {
        const where = and(eq(custom.id, input.id), eq(custom.serverId, serverId));
        if (input.action === "services.delete") {
          if (!(await tx.delete(custom).where(where).returning()).length) missing();
        } else {
          const service = (await services(tx, serverId)).find((c) => c.id === input.id);
          if (!service) return missing();
          if (input.enabled)
            await checkAllowed(
              tx,
              service.domains.map((d) => d.domain),
            );
          await tx.update(custom).set({ enabled: input.enabled }).where(where);
        }
        break;
      }
      case "categories.toggle": {
        if (!catalog.categories.some((c) => c.id === input.id)) return missing();
        const disabled = new Set(server.disabledCategories);
        if (input.enabled) disabled.delete(input.id);
        else disabled.add(input.id);
        await tx
          .update(s.dedicatedServers)
          .set({ disabledCategories: [...disabled], configVersion: server.configVersion + 1 })
          .where(eq(s.dedicatedServers.id, serverId));
        break;
      }
      case "exclusions.add":
        if ((await tx.$count(s.dedicatedExclusions, eq(s.dedicatedExclusions.serverId, serverId))) >= limits.max_exclusions)
          quota();
        await tx
          .insert(s.dedicatedExclusions)
          .values({ serverId, domain: host(input.domain) })
          .onConflictDoNothing();
        break;
      case "exclusions.remove":
        await tx
          .delete(s.dedicatedExclusions)
          .where(and(eq(s.dedicatedExclusions.serverId, serverId), eq(s.dedicatedExclusions.domain, host(input.domain))));
        break;
    }
    return result;
  });
}
