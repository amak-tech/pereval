import raw from "@/generated/pro-backup.json";
import net from "node:net";
import { catalog, type WorkerInfo } from "@/lib/catalog";
import type { nodes } from "@/lib/db/schema";
import { isPublicIPv4 } from "@/lib/ip";

// Private configuration is available to jobs and admin even before publication.
export const proBackup: { domain: string; dns_ip: string; publish: boolean; mirrors: Record<string, string> } | null = raw.backup;

export const tiers = { free: "Free", pro: "Pro", dedicated: "Dedicated" };
export type Tier = keyof typeof tiers;
export function nodeAdminAlertsEnabled(tier: Tier): boolean {
  return tier === "dedicated" || catalog[tier]?.node_admin_alerts === true;
}

export type Registration = Pick<typeof nodes.$inferSelect, "kind" | "name" | "ip" | "enabled">;
export type NodeTarget = {
  ip: string;
  name: string;
  tier: Tier;
  kind: "dns" | "worker" | "mirror" | "dedicated";
  backupDns?: boolean;
  peer?: { name: string; ip: string; region?: string };
  pools: string[];
  weight: number;
  probeTcp443: boolean;
  probeHost: string;
};
export type InventoryRow<T extends Registration> = {
  target: NodeTarget;
  registrations: T[];
  enabled: boolean;
  monitor: boolean;
};

// Both scheduled checks and the admin page use the same inventory. Keep registrations
// separate from the target so no node credentials can enter a saved report.
export function nodeInventory<T extends Registration>(nodes: T[]): InventoryRow<T>[] {
  const rows = new Map<string, InventoryRow<T>>();
  function add(tier: Tier, kind: NodeTarget["kind"], name: string, ip: string, worker?: WorkerInfo) {
    const key = tier + ":" + (ip || name);
    let row = rows.get(key);
    if (!row) {
      const target: NodeTarget = {
        tier, kind, name, ip, pools: [], weight: 1,
        probeTcp443: tier !== "pro" || kind === "dns",
        probeHost: tier === "dedicated" ? "" : catalog[tier]?.domain ?? "",
      };
      row = { target, registrations: [], enabled: true, monitor: false };
      rows.set(key, row);
    }
    if (worker) {
      row.target.pools = worker.pools?.length ? worker.pools : ["default"];
      row.target.weight = worker.weight > 0 ? worker.weight : 1;
    }
    return row;
  }

  for (const tier of ["free", "pro"] as const) {
    const cluster = catalog[tier];
    if (!cluster) continue;
    if (cluster.dns_ip) add(tier, "dns", tier === "free" ? "free-primary" : "pro-dns", cluster.dns_ip);
    for (const worker of cluster.workers) add(tier, "worker", worker.name || worker.ip, worker.ip.trim(), worker);
  }

  if (proBackup && catalog.pro) {
    const dns = add("pro", "dns", "pro-dns-ru", proBackup.dns_ip).target;
    dns.probeHost = proBackup.domain;
    dns.backupDns = true;
    for (const worker of catalog.pro.workers) {
      const ip = proBackup.mirrors[worker.name];
      if (!ip) continue;
      const mirror = add("pro", "mirror", "mir-" + worker.name, ip, worker).target;
      const exit = add("pro", "worker", worker.name, worker.ip).target;
      mirror.peer = { name: exit.name, ip: exit.ip, region: worker.region };
      exit.peer = { name: mirror.name, ip };
    }
  }

  for (const n of nodes) {
    const tier = n.kind === "dedicated" ? "dedicated" : n.kind === "free_primary" ? "free" : "pro";
    const kind = n.kind === "dedicated" ? "dedicated" : n.kind === "pro_worker" ? "worker" : "dns";
    // The CLI permits registration without an IP. Never merge the two Pro DNS roles.
    const dnsIp = n.kind === "pro_dns" && n.name === "pro-dns-ru" ? proBackup?.dns_ip
      : tier !== "dedicated" && kind === "dns" ? catalog[tier]?.dns_ip : "";
    const ip = n.ip?.trim() || dnsIp || "";
    const match = !ip && kind === "worker"
      ? [...rows.values()].find((r) => r.target.tier === tier && (r.target.kind === kind || r.target.kind === "mirror") && r.target.name === n.name)
      : undefined;
    (match ?? add(tier, kind, n.name, ip)).registrations.push(n);
  }

  for (const row of rows.values()) {
    const active = row.registrations.find((n) => n.enabled);
    row.enabled = !!active || !row.registrations.length;
    if (active) row.target.name = active.name;
    const ip = row.target.ip;
    row.monitor = row.enabled && isPublicIPv4(ip) && !ip.startsWith("203.0.113.");
  }
  for (const { target } of rows.values()) {
    if (target.peer) target.peer.name = rows.get("pro:" + target.peer.ip)!.target.name;
  }
  return [...rows.values()];
}

export function probeTcpDirect(ip: string, port = 443, timeoutMs = 4_000): Promise<boolean> {
  return new Promise((resolve) => {
    const sock = net.createConnection({ host: ip, port });
    const done = (ok: boolean) => {
      sock.destroy();
      resolve(ok);
    };
    sock.setTimeout(timeoutMs);
    sock.once("connect", () => done(true));
    sock.once("timeout", () => done(false));
    sock.once("error", () => done(false));
  });
}
