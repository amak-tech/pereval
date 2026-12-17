import { sql } from "@/lib/db/client";
import { env, isMock } from "@/lib/env";
import { family } from "@/lib/dedicated-access";
import { isPublicIPv4 } from "@/lib/ip";
import { dedicatedCheckMail } from "@/lib/mail-templates";
import {
  GLOBALPING_API_BASE,
  runGlobalping,
  type GlobalpingMeasurementResponse,
  type RuProbeNodeResult,
  type RuProbeOptions,
  type RuProbeSummary,
} from "./blockwatch";

const networks = [
  { asn: 3216, name: "Билайн" },
  { asn: 8359, name: "МТС" },
  { asn: 12389, name: "Ростелеком" },
];
const checks = ["UDP/53", "TCP/53", "TCP/443", "TCP/853"] as const;
type Check = (typeof checks)[number];
type Result = { check: Check; first: RuProbeSummary; repeat?: RuProbeSummary };

function parseResult(raw: GlobalpingMeasurementResponse, dns: boolean): RuProbeSummary {
  // Keep the same slot for each ASN across rounds, including missing/offline probes.
  const nodes = networks.map(({ asn, name }): RuProbeNodeResult => {
    const entry = raw.results?.find((r) => r.probe?.country === "RU" && r.probe.asn === asn);
    const result = entry?.result;
    const city = entry?.probe?.city?.trim() || "";
    const node = name + " AS" + asn;
    let ok: boolean | null = null;
    let error: string | null = null;
    let latencyMs: number | null = null;
    if (result?.status === "finished") {
      if (dns) {
        // Public probes have no subscriber IP binding. REFUSED proves that DNS answered.
        if (result.statusCode === 5) ok = true;
        else if (typeof result.statusCode === "number") {
          ok = false;
          error = "неожиданный DNS-код " + result.statusCode;
        }
      } else {
        const stats = result.stats;
        // Globalping reports "finished" even when all TCP connection attempts timed out.
        if (stats?.total && typeof stats.rcv === "number") {
          ok = stats.rcv > 0;
          if (!ok) error = "нет ответа";
          if (ok && typeof stats.avg === "number") latencyMs = Math.round(stats.avg);
        }
      }
    } else if (
      result?.status === "failed" &&
      /timed? out|timeout|no reply|unreachable|connection refused/i.test(result.rawOutput ?? "")
    ) {
      ok = false;
      error = "нет соединения";
    }
    return { node, city, ok, error, latencyMs };
  });
  return {
    requestId: raw.id ?? null,
    ok: nodes.filter((n) => n.ok).length,
    responded: nodes.filter((n) => n.ok !== null).length,
    total: networks.length,
    nodes,
    error: null,
  };
}

function measure(ip: string, check: Check, opts: RuProbeOptions) {
  const dns = check === "UDP/53";
  return runGlobalping(
    {
      type: dns ? "dns" : "ping",
      target: dns ? "pereval.top" : ip,
      locations: networks.map(({ asn }) => ({ country: "RU", asn, limit: 1 })),
      measurementOptions: dns
        ? { protocol: "UDP", resolver: ip, query: { type: "A" } }
        : { protocol: "TCP", port: Number(check.split("/")[1]), packets: 2 },
    },
    (raw) => parseResult(raw, dns),
    opts,
  );
}

export async function probeDedicated(ip: string, opts: RuProbeOptions = {}) {
  if (!isPublicIPv4(ip)) throw Error("Для проверки Dedicated нужен публичный IPv4");
  const results: Result[] = await Promise.all(checks.map(async (check) => ({ check, first: await measure(ip, check, opts) })));
  const retry = results.filter((r) => r.first.ok !== networks.length);
  if (retry.length) {
    const delay = opts.recheckDelayMs ?? 10_000;
    if (opts.sleep) await opts.sleep(delay);
    else await new Promise((resolve) => setTimeout(resolve, delay));
    await Promise.all(
      retry.map(async (r) => {
        r.repeat = await measure(ip, r.check, opts);
      }),
    );
  }

  const failures: string[] = [];
  let incomplete = false;
  for (const { check, first, repeat } of results) {
    for (const [index, network] of networks.entries()) {
      const last = (repeat ?? first).nodes[index]?.ok;
      if (last === true) continue;
      if (last === false && first.nodes[index]?.ok === false) failures.push(network.name + " " + check);
      else incomplete = true;
    }
  }
  const status = failures.length ? "failed" : incomplete ? "unknown" : "ok";
  return { status, failures, results } as const;
}

function describe(check: Check, summary: RuProbeSummary, repeat = false) {
  const lines = [check + (repeat ? " · повтор" : "") + " · " + summary.ok + "/" + networks.length];
  for (const n of summary.nodes) {
    const outcome =
      n.ok === null
        ? "нет данных"
        : !n.ok
          ? n.error
          : check === "UDP/53"
            ? "REFUSED"
            : n.latencyMs === null
              ? "ответ получен"
              : n.latencyMs + " мс";
    lines.push("  " + n.node + (n.city ? ", " + n.city : "") + " — " + outcome);
  }
  if (!summary.nodes.length) lines.push("  Нет данных Globalping" + (summary.error?.includes("429") ? " (лимит запросов)" : ""));
  if (summary.requestId) lines.push(GLOBALPING_API_BASE + "/measurements/" + encodeURIComponent(summary.requestId));
  return lines.join("\n");
}

type Target = { id: string; ip: string; lease: string; user_id: string; email: string; location: string; provider_id: string | null };

export async function checkIssuedDedicated(opts: RuProbeOptions = {}) {
  const e = env();
  if (isMock() || e.DEDICATED_AUTOMATION !== "1" || !e.ADMIN_EMAIL) return;
  // Claim one newly ready instance without holding a DB transaction across external calls.
  // An interrupted job becomes eligible again after the lease expires.
  const [target] = await sql()<Target[]>`with pending as (
    select i.id, d.user_id, u.email, d.location
    from dedicated_instances i join dedicated_servers d on d.id=i.server_id join users u on u.id=d.user_id
    where i.ru_check_at<=now() and i.status='ready' and d.status='ready' and i.ip is not null
    order by i.ru_check_at limit 1 for update of i skip locked
  )
  update dedicated_instances i set ru_check_at=now()+interval '6 minutes'
  from pending p where i.id=p.id
  returning i.id,host(i.ip) ip,i.provider_id,i.ru_check_at::text as lease,p.user_id,p.email,p.location`;
  if (!target) return;
  const { status, failures, results } = await probeDedicated(target.ip, opts);
  const location = family.locations.find((l) => l.id === target.location)?.name ?? target.location;
  const text = [
    target.email + " · " + (target.provider_id ? location + " · VPS " + target.provider_id : "Внешний VPS"),
    target.ip + " · " + new Date().toLocaleString("ru-RU", { timeZone: "Europe/Moscow" }) + " МСК",
    "",
    status === "failed"
      ? "Повторный сбой — " + failures.join(", ") + ". Проверьте доступ клиента и решите, нужна ли замена сервера."
      : status === "unknown"
        ? "Недостаточно данных для вывода. Проверьте результаты Globalping вручную перед заменой."
        : "Все четыре проверки прошли в трёх российских сетях.",
    "UDP/53 проверяет ответ DNS на запрос pereval.top. Для постороннего IP ожидается REFUSED. На TCP проверяется соединение без токенов клиента.",
    "",
    ...results.flatMap((r) => [describe(r.check, r.first), ...(r.repeat ? [describe(r.check, r.repeat, true)] : []), ""]),
  ].join("\n");
  const mail = dedicatedCheckMail(status, target.ip, text, target.user_id);
  // Drop stale results after replacement or release. Completing the check and
  // writing the single report (or alert with the report) commit together.
  await sql().begin(async (tx) => {
    const [current] = await tx`update dedicated_instances i set ru_check_at=null from dedicated_servers d
      where i.id=${target.id} and i.server_id=d.id and d.user_id=${target.user_id}
      and i.status='ready' and d.status='ready' and host(i.ip)=${target.ip}
      and i.ru_check_at=${target.lease}::timestamptz returning i.id`;
    if (!current) return;
    await tx`insert into mail_outbox(id,"to",subject,text,html)
      values(${"dedicated-ru:" + target.id},${e.ADMIN_EMAIL},${mail.subject},${mail.text},${mail.html})
      on conflict(id) do nothing`;
  });
}
