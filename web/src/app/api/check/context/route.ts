import { detectNetwork } from "@/lib/network-asn";
import { and, desc, eq, gt, sql as dsql } from "drizzle-orm";
import { auth } from "@/lib/auth";
import { catalog } from "@/lib/catalog";
import { db, schema } from "@/lib/db/client";
import { type CheckAccountContext, type CheckContextResponse, type CheckDedicatedContext, type PoolRoutes, type RouteSelections } from "@/lib/diagnostics";
import { env } from "@/lib/env";
import { handle, json } from "@/lib/http";
import { clientIp, isPublicIPv4 } from "@/lib/ip";
import { checkProAccess } from "@/lib/check-pro-access";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

type Preview = { routes: PoolRoutes; switches?: RouteSelections };

async function previewRoutes(domain: string, headers: Record<string, string>): Promise<Preview> {
  try {
    const response = await fetch(`https://${domain}/check-routes`, {
      headers, cache: "no-store", redirect: "error", signal: AbortSignal.timeout(1500),
    });
    if (!response.ok) return { routes: {} };
    const data = await response.json();
    // Отсутствие _switch означает, что DNS ещё не поддерживает переключение.
    const switches: RouteSelections | undefined = data._switch ? {} : undefined;
    if (switches) {
      for (const pool of Object.keys(catalog.meta.proxy_checks ?? {})) {
        const selected = data._switch[pool];
        if (headers["X-Check-User"]) {
          if (typeof selected === "string" && isPublicIPv4(selected)) switches[pool] = selected;
        } else if (Number.isFinite(selected) && selected > Date.now() / 1000) {
          switches[pool] = selected;
        }
      }
    }
    // null означает, что DNS не нашёл свободного узла. Отсутствие ключа — сбой проверки.
    const routes = Object.fromEntries(Object.keys(catalog.meta.proxy_checks ?? {})
      .filter(pool => data[pool] === null || isPublicIPv4(data[pool]))
      .map(pool => [pool, data[pool]]));
    return { routes, switches };
  } catch {
    return { routes: {} };
  }
}

async function loadAccountContext(userId: string, detectedIp: string | null): Promise<CheckAccountContext> {
  const e = env();
  const now = new Date();

  const { mode, subscriptionStatus } = await checkProAccess(userId, now);

  const tokens = await db()
    .select()
    .from(schema.accessTokens)
    .where(eq(schema.accessTokens.userId, userId))
    .orderBy(desc(schema.accessTokens.createdAt));
  const activeToken = tokens.find((t) => !t.revokedAt) ?? null;

  const ips = await db()
    .select({ ip: schema.boundIps.ip })
    .from(schema.boundIps)
    .where(eq(schema.boundIps.userId, userId));
  const ipBound = Boolean(detectedIp && ips.some((row) => row.ip && String(row.ip) === detectedIp));

  let ipInDynamicAcl = false;
  let dynamicAclExpiresAt: string | null = null;
  if (detectedIp && isPublicIPv4(detectedIp)) {
    const [aclRow] = await db()
      .select({ expiresAt: schema.aclDynamic.expiresAt })
      .from(schema.aclDynamic)
      .where(
        and(
          eq(schema.aclDynamic.userId, userId),
          eq(schema.aclDynamic.ip, detectedIp),
          gt(schema.aclDynamic.expiresAt, now),
        ),
      )
      .limit(1);
    if (aclRow) {
      ipInDynamicAcl = true;
      dynamicAclExpiresAt = aclRow.expiresAt.toISOString();
    }
  }

  const [policy] = await db()
    .select({ disabledCategories: schema.userPolicy.disabledCategories, preferredRegion: schema.userPolicy.preferredRegion })
    .from(schema.userPolicy)
    .where(eq(schema.userPolicy.userId, userId))
    .limit(1);

  const [act] = await db()
    .select({ last: dsql<Date | null>`max(${schema.tokenActivity.lastSeen})` })
    .from(schema.tokenActivity)
    .where(eq(schema.tokenActivity.userId, userId));

  const proDomain = catalog.pro?.domain ?? e.PRO_DOMAIN;

  const headers = { "X-Check-User": userId, "X-Check-Region": policy?.preferredRegion ?? "" };
  const [main, backup] = await Promise.all([
    mode === "proxy" && catalog.pro ? previewRoutes(proDomain, headers) : { routes: {}, switches: undefined },
    mode === "proxy" && catalog.pro?.backup ? previewRoutes(catalog.pro.backup.domain, headers) : undefined,
  ]);
  return {
    authenticated: true,
    routes: main.routes,
    backupRoutes: backup?.routes,
    mode,
    subscriptionStatus,
    switches: main.switches,
    backupSwitches: backup?.switches,
    preferredRegion: policy?.preferredRegion ?? null,
    ipBound,
    ipInDynamicAcl,
    dynamicAclExpiresAt,
    lastDnsSeenAt: act?.last ? new Date(act.last).toISOString() : null,
    disabledCategories: policy?.disabledCategories ?? [],
    dohUrl: activeToken ? `https://${proDomain}/dns/${activeToken.token}` : null,
    dotHost: activeToken ? `${activeToken.token}.${proDomain}` : null,
  };
}

async function loadDedicatedContext(userId: string): Promise<CheckDedicatedContext | null> {
  const { dedicatedServers: servers, dedicatedInstances: instances, nodes } = schema;
  const [row] = await db()
    .select({ dnsIp: dsql<string>`host(${instances.ip})`, disabledCategories: servers.disabledCategories })
    .from(servers)
    .innerJoin(instances, eq(instances.serverId, servers.id))
    .innerJoin(nodes, eq(nodes.id, instances.nodeId))
    .where(and(eq(servers.userId, userId), eq(servers.status, "ready"), eq(instances.status, "ready"),
      eq(nodes.tenantUserId, userId), eq(nodes.enabled, true), eq(nodes.kind, "dedicated")))
    .orderBy(desc(instances.createdAt))
    .limit(1);
  return row && isPublicIPv4(row.dnsIp) ? row : null;
}

export async function GET(req: Request) {
  return handle(async () => {
    const e = env();
    const rawIp = clientIp(req.headers);
    const detectedIp = rawIp && rawIp !== "0.0.0.0" ? rawIp : null;

    const originHost = (() => {
      try {
        return new URL(catalog.meta.origin || e.PUBLIC_ORIGIN).hostname;
      } catch {
        return "pereval.top";
      }
    })();
    const checkDomain = catalog.meta.check_domain || `check.${originHost}`;
    const checkUrl = `https://${checkDomain}/ping`;
    const ipv6CheckUrl = e.IPV6_CHECK_URL.trim() || null;

    const freePreview = detectedIp ? previewRoutes(catalog.free.domain, { "X-Check-IP": detectedIp }) : { routes: {} };
    let account: CheckAccountContext | null = null;
    let dedicated: CheckDedicatedContext | null = null;
    try {
      const session = await auth();
      if (session?.user?.id) {
        const userId = session.user.id;
        [account, dedicated] = await Promise.all([
          loadAccountContext(userId, detectedIp).catch(() => null),
          loadDedicatedContext(userId).catch(() => null),
        ]);
      }
    } catch {
      // Неавторизованный запрос или недоступность сессии не должны ломать диагностику
      account = null;
    }

    const freeWorkers = Array.from(
      new Set([catalog.free.dns_ip, ...catalog.free.workers.map((w) => w.ip)].filter(Boolean)),
    );
    const proWorkers = catalog.pro
      ? Array.from(new Set(catalog.pro.workers.map((w) => w.ip).filter(Boolean)))
      : [];

    const payload: CheckContextResponse = {
      detectedIp,
      network: detectedIp ? await detectNetwork(detectedIp) : null,
      checkDomain,
      checkUrl,
      ipv6CheckUrl,
      free: {
        domain: catalog.free.domain || e.FREE_DOMAIN,
        dnsIp: catalog.free.dns_ip || e.FREE_DNS_IP,
        dohUrl: catalog.free.doh_url,
        dotHost: catalog.free.dot_host,
        workerIps: freeWorkers,
        ...await freePreview,
      },
      pro: catalog.pro
        ? {
            domain: catalog.pro.domain || e.PRO_DOMAIN,
            dnsIp: catalog.pro.dns_ip || e.PRO_DNS_IP,
            workerIps: proWorkers,
          }
        : null,
      account,
      dedicated,
    };

    return json(payload);
  });
}
