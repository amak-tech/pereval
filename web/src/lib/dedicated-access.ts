import { createCipheriv, createDecipheriv, hkdfSync, randomBytes } from "node:crypto";
import { and, eq, sql } from "drizzle-orm";
import { parse } from "tldts";
import type { Admin } from "./admin";
import { catalog } from "./catalog";
import raw from "@/generated/services.json";
import { generateAccessToken } from "./crypto";
import { db, schema as s } from "./db/client";
import { normalizeDomain } from "./domain-list";
import { env, isMock } from "./env";
import { HttpError } from "./http";

export const family: Omit<typeof raw.dedicated, "locations"> & {
  locations: { id: string; name: string; recommended?: boolean }[];
} = raw.dedicated;
export function familySalesOpen(email?: string | null) {
  const e = env();
  const beta = e.DEDICATED_BETA_EMAILS.toLowerCase().split(",").map(v => v.trim()).filter(Boolean);
  return family.enabled && family.locations.length > 0 && e.DEDICATED_SALES === "1" &&
    e.DEDICATED_SALES_LIMIT > 0 && (!email || !beta.length || beta.includes(email.toLowerCase()));
}

export const plan = "dedicated_family";
export function dedicatedChecksEnabled() {
  return !isMock() && env().DEDICATED_AUTOMATION === "1" && !!env().ADMIN_EMAIL;
}

export function supportsProxyProbe(software: string | null) {
  return Number(/^dedicated-(\d+)$/.exec(software ?? "")?.[1]) >= 6;
}

export type Tx = Parameters<Parameters<ReturnType<typeof db>["transaction"]>[0]>[0];
export const invalid = (message: string): never => {
  throw new HttpError(400, message);
};

export function host(value: string): string {
  const name = normalizeDomain(value);
  const parsed = name && parse(name, { allowPrivateDomains: true });
  if (!name || !parsed || !parsed.domain || !(parsed.isIcann || parsed.isPrivate))
    return invalid("Укажите доменное имя, например example.org.");
  return name;
}

export function overlaps(a: string, b: string) {
  return a === b || a.endsWith("." + b) || b.endsWith("." + a);
}
const reserved = [
  new URL(catalog.meta.origin).hostname,
  ...catalog.meta.cert_domains.map((d) => d.replace(/^\*\./, "")),
  family.domain,
  ...catalog.passthrough.domains,
  ...catalog.categories.flatMap((c) => c.services.flatMap((service) => service.domains)),
].filter(Boolean);

export function customHost(value: string) {
  const domain = host(value);
  if (reserved.some((d) => overlaps(d, domain))) return invalid("Домен уже есть в каталоге или зарезервирован Перевалом.");
  return domain;
}

// Bind the ciphertext to this profile and server. Never expose AUTH_SECRET to nodes.
function key(server: string) {
  const secret = env().AUTH_SECRET;
  if (env().NODE_ENV === "production" && secret.startsWith("dev-only-secret-"))
    throw new HttpError(503, "Не задан ключ приложения.");
  return Buffer.from(hkdfSync("sha256", secret, server, "pereval/dedicated/profile/v1", 32));
}
export function seal(server: string, profile: string, value: string) {
  const iv = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", key(server), iv);
  cipher.setAAD(Buffer.from(profile));
  return Buffer.concat([iv, cipher.update(value, "utf8"), cipher.final(), cipher.getAuthTag()]).toString("base64url");
}
export function unseal(server: string, profile: string, value: string) {
  const bytes = Buffer.from(value, "base64url");
  const cipher = createDecipheriv("aes-256-gcm", key(server), bytes.subarray(0, 12));
  cipher.setAAD(Buffer.from(profile));
  cipher.setAuthTag(bytes.subarray(-16));
  return Buffer.concat([cipher.update(bytes.subarray(12, -16)), cipher.final()]).toString();
}

export async function queueServer(tx: Tx, server: typeof s.dedicatedServers.$inferSelect, location: string) {
  if (!family.locations.some((l) => l.id === location)) return invalid("Страна пока недоступна.");
  if (server.status !== "pending") throw new HttpError(409, "Сервер уже запрошен.");
  await tx
    .insert(s.dedicatedOperations)
    .values({ serverId: server.id, kind: "create", idempotencyKey: "create:" + server.id + ":" + server.configVersion })
    .onConflictDoNothing();
  await tx.update(s.dedicatedServers).set({ location, status: "provisioning" }).where(eq(s.dedicatedServers.id, server.id));
}

export async function manualDedicated(admin: Admin, userId: string, days: number | null, location = "", provision = false) {
  if (days !== null && (!Number.isInteger(days) || days < 1 || days > 3660)) return invalid("Срок от 1 до 3660 дней.");
  if (location && !family.locations.some((l) => l.id === location)) return invalid("Страна недоступна.");
  return db().transaction(async (tx) => {
    const [user] = await tx.select({ id: s.users.id }).from(s.users).where(eq(s.users.id, userId)).for("update");
    if (!user) throw new HttpError(404, "Нет такого пользователя.");
    const [sub] = await tx
      .select()
      .from(s.subscriptions)
      .where(and(eq(s.subscriptions.userId, userId), eq(s.subscriptions.plan, plan), eq(s.subscriptions.provider, "manual")))
      .for("update");
    const [existing] = await tx.select().from(s.dedicatedServers).where(eq(s.dedicatedServers.userId, userId)).for("update");
    if (days === null && (!existing || !sub)) throw new HttpError(409, "Нет ручной подписки.");
    const server =
      existing ??
      (
        await tx
          .insert(s.dedicatedServers)
          .values({ userId, slug: generateAccessToken().slice(0, 12), location })
          .returning()
      )[0]!;
    const now = new Date();
    const base = sub?.status === "active" && sub.periodEnd && sub.periodEnd > now ? sub.periodEnd : now;
    const periodEnd = days === null ? now : new Date(base.getTime() + days * 86400000);
    const fields = { status: days === null ? ("expired" as const) : ("active" as const), periodEnd, updatedAt: now };
    if (sub) await tx.update(s.subscriptions).set(fields).where(eq(s.subscriptions.id, sub.id));
    else await tx.insert(s.subscriptions).values({ ...fields, userId, plan, provider: "manual", startedAt: now });
    if (days !== null && provision) await queueServer(tx, server, location || server.location);
    await tx
      .update(s.dedicatedServers)
      .set({
        ...(days !== null && !provision && location && server.status === "pending" ? { location } : {}),
        configVersion: sql`config_version + 1`,
      })
      .where(eq(s.dedicatedServers.id, server.id));
    await tx
      .insert(s.auditLog)
      .values({
        userId: admin.id,
        action: days === null ? "dedicated.revoke" : "dedicated.grant",
        details: { admin: admin.email, targetUserId: userId, days, location, provision, periodEnd },
      });
    return periodEnd;
  });
}
