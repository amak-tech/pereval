import type { BlockWatchEntry, BlockWatchReport } from "@/jobs/blockwatch";
import { proBackup, type InventoryRow, type NodeTarget, type Registration } from "@/jobs/node-targets";
import type { NodeWatchReport } from "@/jobs/nodewatch";

export function currentProbe(t: NodeTarget, entry?: BlockWatchEntry) {
  if (t.kind !== "mirror") return entry?.kind === "mirror" ? undefined : entry;
  // The same IP can be reassigned. Results for another exit or pool set don't apply.
  const checks = entry?.proHttps;
  if (entry?.kind !== "mirror" || !checks || checks.length !== t.pools.length ||
      !t.pools.every(pool => checks.some(r => r.pool === pool && r.exitIp === t.peer?.ip))) return;
  return entry;
}

export function mirrorStatuses(rows: InventoryRow<Registration>[], now: Date, load: NodeWatchReport | null, block: BlockWatchReport | null) {
  const statuses = new Map<string, { ok: boolean; label: string; detail?: string }>();
  if (!proBackup) return statuses;
  const dns = rows.find(r => r.target.backupDns);
  const data = load?.backup;
  const fresh = (ms: number, minutes: number) => ms <= +now + 30_000 && ms >= +now - minutes * 60_000;
  const tcp = (ip: string) => load?.health?.find(h => h.tier === "pro" && h.ip === ip)?.reachable;
  for (const row of rows) {
    const t = row.target;
    if (t.kind !== "mirror" || !t.peer) continue;
    const exit = rows.find(r => r.target.tier === "pro" && r.target.ip === t.peer?.ip);
    const probe = currentProbe(t, block?.nodes.find(n => n.tier === "pro" && n.ip === t.ip));
    const worker = data?.workers.find(w => w.ip === t.ip);
    let label: string | undefined;
    let detail: string | undefined;
    if (!row.enabled) label = "Зеркало отключено";
    else if (!dns?.enabled) label = "DNS отключён";
    else if (!exit?.enabled) label = "Выход отключён";
    else if (!load || !data || data.domain !== proBackup.domain || data.dnsIp !== dns.target.ip) label = "Нет данных DNS";
    else if (!fresh(data.updated_at * 1000, 3) || !fresh(Date.parse(load.checkedAt), 3)) label = "Данные устарели";
    else if (!worker) label = "Нет зеркала в DNS";
    else if (worker.exit_ip !== t.peer.ip) {
      label = "Другой выход в DNS";
      detail = "DNS указывает " + worker.exit_ip;
    } else {
      detail = "Проверка с DNS · " + worker.latency_ms + " мс" + (worker.last_error ? " · " + worker.last_error : "");
      if (!worker.healthy) label = "Исключено из DNS";
      else if (worker.last_error) label = "Ошибка пробы DNS";
      else if (!row.registrations.length || !dns.registrations.length || !exit.registrations.length) label = "Нет регистрации";
      else if (!tcp(t.ip) || !tcp(dns.target.ip)) label = "TCP не подтверждён";
      else if (!probe) label = "Ожидание HTTPS";
      else if (!fresh(Date.parse(probe.checkedAt), 40)) label = "HTTPS устарел";
      else if (!probe.proHttps?.every(r => r.ok)) label = "Выход не подтверждён";
    }
    statuses.set(t.ip, { ok: !label, label: label ?? "Выход подтверждён", detail });
  }
  return statuses;
}

export function roleLabel(t: NodeTarget) {
  if (t.backupDns) return "Резервный DNS · Россия";
  if (t.kind === "mirror") return "Зеркало · Россия";
  if (t.kind === "worker") return t.peer ? "Выход Pro" : "Прокси";
  if (t.kind === "dedicated") return "DNS + прокси";
  return t.tier === "free" ? "DNS · Primary" : "Основной DNS";
}
