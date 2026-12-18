import { sql } from "@/lib/db/client";
import { env } from "@/lib/env";
import { dedicatedChecksEnabled, family, supportsProxyProbe } from "@/lib/dedicated-access";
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
  { asn: 12389, name: "Ростелеком", city: "Kostroma", label: "Кострома" },
  { asn: 12389, name: "Ростелеком", city: "Yoshkar-Ola", label: "Йошкар-Ола" },
  { asn: 12389, name: "Ростелеком", city: "Ilanskiy", label: "Иланский" },
  { asn: 51570, name: "Дом.ру", city: "Saint Petersburg", label: "Санкт-Петербург" },
  { asn: 35807, name: "SkyNet", city: "Saint Petersburg", label: "Санкт-Петербург" },
  { asn: 41733, name: "Дом.ру", city: "Saint Petersburg", label: "Санкт-Петербург" },
  { asn: 28762, name: "Citytelecom", city: "Saint Petersburg", label: "Санкт-Петербург" },
  { asn: 3216, name: "Билайн", city: "Novosibirsk", label: "Новосибирск" },
  { asn: 8359, name: "МТС", city: "Novosibirsk", label: "Новосибирск" },
];
type Network = (typeof networks)[number];
const checks = ["UDP/53", "TCP/53", "TCP/853", "TCP/443", "HTTP/80", "HTTPS/443"] as const;
type Check = (typeof checks)[number];
type Result = { check: Check; first: RuProbeSummary; repeat?: RuProbeSummary };

function matchesBeacon(body: string, ip: string) {
  try {
    const data = JSON.parse(body);
    return data?.pereval === true && data.tier === "dedicated" && data.mode === "proxy" && data.nodeIp === ip;
  } catch {
    return false;
  }
}

type CheckOptions = RuProbeOptions & { legacyNode?: boolean };

function parseResult(raw: GlobalpingMeasurementResponse, check: Check, ip: string, targets: Network[], legacyNode = false): RuProbeSummary {
  // Probe order is not guaranteed. Neither ASN nor city alone identifies a location.
  const nodes = targets.map(({ asn, name, city, label }): RuProbeNodeResult => {
    const entry = raw.results?.find(({ probe }) => probe?.country === "RU" && probe.asn === asn &&
      probe.city?.trim().toLowerCase() === city.toLowerCase());
    const result = entry?.result;
    const node = name + " AS" + asn;
    let ok: boolean | null = null;
    let error: string | null = null;
    let latencyMs: number | null = null;
    if (result?.status === "finished") {
      const code = result.statusCode;
      if (typeof result.timings?.total === "number") latencyMs = Math.round(result.timings.total);
      if (check === "UDP/53" || check === "TCP/53") {
        // Unbound probes must receive REFUSED. An ISP resolver can also answer the query.
        if (code === 5) ok = true;
        else if (typeof code === "number") error = "DNS-код " + code + ", источник ответа не подтверждён";
      } else if (check === "HTTPS/443" || check === "HTTP/80") {
        if (result.resolvedAddress && result.resolvedAddress !== ip) error = "другой адрес назначения";
        else if (typeof code === "number") {
          if (check === "HTTP/80") {
            ok = code === 403;
            if (!ok) error = "HTTP " + code + " вместо отказа 403";
          } else if (code !== 200 || result.tls?.authorized === false) {
            ok = false;
            error = code !== 200 ? "HTTPS " + code : "сертификат не подтверждён";
          } else if (result.rawBody && result.tls?.authorized === true) {
            ok = matchesBeacon(result.rawBody, ip);
            if (!ok) error = "маячок не подтвердил выход через этот VPS";
          } else error = "нет тела ответа или данных TLS";
        }
      } else {
        const stats = result.stats;
        if (stats?.total && typeof stats.rcv === "number") {
          ok = stats.rcv > 0;
          if (!ok) error = "нет ответа";
          if (ok && typeof stats.avg === "number") latencyMs = Math.round(stats.avg);
        }
      }
    } else if (result?.status === "failed" && (!result.failureSource ||
      result.failureSource === "target" || result.failureSource === "resolver")) {
      const detail = result.rawOutput ?? "";
      if (legacyNode && check === "HTTPS/443" && /disconnected before secure TLS|ECONNRESET|connection reset/i.test(detail)) {
        // Old nodes close unbound connections before TLS. This proves neither
        // a relay failure nor successful forwarding to the control plane.
        return { node, city: label, ok: null, error: "на ноде нет маршрута проверки", latencyMs };
      }
      if (/TLS handshake|secure TLS|SSL|certificate/i.test(detail)) error = "сбой TLS";
      else if (/first response byte/i.test(detail)) error = "нет ответа HTTP";
      else if (/timed? out|timeout|no reply|unreachable|connection refused|connection reset|ECONNRESET|socket hang up/i.test(detail))
        error = "нет соединения";
      if (error) ok = false;
    }
    return { node, city: label, ok, error, latencyMs };
  });
  return {
    requestId: raw.id ?? null,
    ok: nodes.filter((n) => n.ok).length,
    responded: nodes.filter((n) => n.ok !== null).length,
    total: targets.length,
    nodes,
    error: null,
  };
}

function measurement(ip: string, check: Check) {
  if (check === "UDP/53" || check === "TCP/53") {
    return {
      type: "dns" as const, target: "pereval.top",
      measurementOptions: { protocol: check.split("/")[0], resolver: ip, query: { type: "A" } },
    };
  }
  if (check === "HTTP/80" || check === "HTTPS/443") {
    const tls = check === "HTTPS/443";
    const host = (tls ? "check-dedicated-proxy." : "check.") + new URL(env().PUBLIC_ORIGIN).hostname;
    return {
      type: "http" as const, target: ip,
      measurementOptions: { protocol: tls ? "HTTPS" : "HTTP", port: tls ? 443 : 80, request: { host, path: "/ping", method: "GET" } },
    };
  }
  return { type: "ping" as const, target: ip, measurementOptions: { protocol: "TCP", port: check === "TCP/853" ? 853 : 443, packets: 2 } };
}

function measure(ip: string, check: Check, opts: CheckOptions, targets = networks) {
  return runGlobalping(
    {
      ...measurement(ip, check),
      locations: targets.map(({ asn, city }) => ({ country: "RU", asn, city, limit: 1 })),
    },
    (raw) => parseResult(raw, check, ip, targets, opts.legacyNode),
    opts,
  );
}

function retryTargets(result: Result) {
  return networks.filter((_, i) => result.first.nodes[i]?.ok !== true);
}

function finalNodes({ first, repeat }: Result) {
  // Both rounds are parsed in requested location order, including offline slots.
  let retryIndex = 0;
  return networks.map((network, i) => {
    const initial = first.nodes[i]?.ok;
    const last = initial === true ? true : repeat?.nodes[retryIndex++]?.ok;
    const ok = last === true ? true : initial === false && last === false ? false : null;
    return { network, ok };
  });
}

export async function probeDedicated(ip: string, opts: CheckOptions = {}) {
  if (!isPublicIPv4(ip)) throw Error("Для проверки Dedicated нужен публичный IPv4");
  const results: Result[] = await Promise.all(checks.map(async (check) => ({ check, first: await measure(ip, check, opts) })));
  const retry = results.filter((r) => r.first.ok !== networks.length);
  if (retry.length) {
    const delay = opts.recheckDelayMs ?? 10_000;
    if (opts.sleep) await opts.sleep(delay);
    else await new Promise((resolve) => setTimeout(resolve, delay));
    await Promise.all(
      retry.map(async (r) => {
        r.repeat = await measure(ip, r.check, opts, retryTargets(r));
      }),
    );
  }

  const failures: string[] = [];
  let incomplete = false;
  const summary = results.map((result) => {
    const nodes = finalNodes(result);
    for (const { network, ok } of nodes) {
      if (ok === false) failures.push(network.name + " AS" + network.asn + ", " + network.label + " · " + result.check);
      if (ok === null) incomplete = true;
    }
    const passed = nodes.filter(n => n.ok).length;
    const unknown = nodes.filter(n => n.ok === null).length;
    return result.check + " · " + passed + "/" + nodes.length + (unknown ? " · без подтверждения " + unknown : "");
  });
  const status = failures.length ? "failed" : incomplete ? "unknown" : "ok";
  return { status, failures, results, summary } as const;
}

function describe(check: Check, summary: RuProbeSummary, repeat = false) {
  const lines = [check + (repeat ? " · повтор" : "") + " · " + summary.ok + "/" + summary.total];
  const success: Record<Check, string> = {
    "UDP/53": "REFUSED", "TCP/53": "REFUSED", "TCP/443": "соединение", "TCP/853": "соединение",
    "HTTP/80": "403", "HTTPS/443": "прокси подтверждён",
  };
  for (const n of summary.nodes) {
    const outcome = n.ok
      ? success[check] + (n.latencyMs === null ? "" : ", " + n.latencyMs + " мс")
      : n.error ?? "нет данных";
    lines.push("  " + n.node + ", " + n.city + " — " + outcome);
  }
  if (!summary.nodes.length) lines.push("  Нет данных Globalping" + (summary.error?.includes("429") ? " (лимит запросов)" : ""));
  if (summary.requestId) lines.push(GLOBALPING_API_BASE + "/measurements/" + encodeURIComponent(summary.requestId));
  return lines.join("\n");
}

type Target = { id: string; ip: string; lease: string; user_id: string; email: string; location: string; provider_id: string | null; software_version: string | null };

export async function checkIssuedDedicated(opts: RuProbeOptions = {}) {
  const e = env();
  if (!dedicatedChecksEnabled()) return;
  // Both automatic and manual checks share one lease per instance.
  // An interrupted job becomes eligible again after the lease expires.
  const [target] = await sql()<Target[]>`with pending as (
    select i.id, d.user_id, u.email, d.location
    from dedicated_instances i join dedicated_servers d on d.id=i.server_id join users u on u.id=d.user_id
    where i.ru_check_at<=now() and i.status='ready' and d.status='ready' and i.ip is not null
    order by i.ru_check_at limit 1 for update of i skip locked
  )
  update dedicated_instances i set ru_check_at=now()+interval '6 minutes'
  from pending p where i.id=p.id
  returning i.id,host(i.ip) ip,i.provider_id,i.software_version,i.ru_check_at::text as lease,p.user_id,p.email,p.location`;
  if (!target) return;
  const legacyNode = !supportsProxyProbe(target.software_version);
  const { status, failures, results, summary } = await probeDedicated(target.ip, { ...opts, legacyNode });
  const location = family.locations.find((l) => l.id === target.location)?.name ?? target.location;
  const report = [
    status === "failed"
      ? "Повторный сбой — " + failures.join(", ") + ". Проверьте доступ клиента и решите, нужна ли замена сервера."
      : status === "unknown"
        ? "Недостаточно данных для вывода. Проверьте результаты Globalping вручную перед заменой."
        : "DNS и прокси проверены во всех девяти точках.",
    "",
    "Итог по точкам с учётом повторных измерений",
    ...summary,
    "",
    "DNS по UDP и TCP должен ответить REFUSED. На HTTP ожидается 403 для непривязанного IP.",
    legacyNode
      ? "Для подтверждения HTTPS через прокси требуется dedicated-6 или новее. Штатный отказ старой ноды не считается сбоем."
      : "HTTPS подтверждает проксирование до контрольного сервера с выходом через IP этого VPS.",
    "TCP/443 и TCP/853 проверяют только соединение. Токены клиентов не используются.",
    "",
    ...results.flatMap((r) => [describe(r.check, r.first), ...(r.repeat ? [describe(r.check, r.repeat, true)] : []), ""]),
  ].join("\n");
  const text = [
    target.email + " · " + (target.provider_id ? location + " · VPS " + target.provider_id : "Внешний VPS"),
    target.ip + " · " + new Date().toLocaleString("ru-RU", { timeZone: "Europe/Moscow" }) + " МСК",
    "", report,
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
    const key = "dedicated-ru:" + target.id;
    await tx`insert into settings(key,value) values(${key},${JSON.stringify({ status, report, ip: target.ip })}::text::jsonb)
      on conflict(key) do update set value=excluded.value,updated_at=now()`;
    await tx`insert into mail_outbox(id,"to",subject,text,html)
      values(${"dedicated-ru:" + crypto.randomUUID()},${e.ADMIN_EMAIL},${mail.subject},${mail.text},${mail.html})`;
  });
}
