import { z } from "zod";
import { catalog, proMirrors } from "@/lib/catalog";
import { CONTROL_PROBES } from "@/lib/diagnostics";

const { meta, free, pro } = catalog;
export const beacon = meta.check_domain ?? "check.pereval.top";
export const resolvers = [
  ["free", free.domain, free.dns_ip],
  ...(pro ? [["pro", pro.domain, pro.dns_ip]] : []),
  ...(pro?.backup ? [["pro-ru", pro.backup.domain, pro.backup.dns_ip]] : []),
];
export const targets = [
  ["beacon", beacon],
  ...Object.entries(meta.proxy_checks ?? {}).map(([pool, host]) => ["pool." + pool, host]),
  ["site.pereval", new URL(meta.origin).hostname],
  ...CONTROL_PROBES.map(p => ["site." + p.id, new URL(p.url).hostname]),
];
export const nodes = [
  [free.dns_ip, "free-primary"],
  ...(pro ? [[pro.dns_ip, "pro-dns"]] : []),
  ...(pro?.backup ? [[pro.backup.dns_ip, "pro-dns-ru"]] : []),
  ...proMirrors().map(m => [m.ip, m.name]),
  ...[...free.workers, ...pro?.workers ?? []].map(w => [w.ip, w.name]),
];

const names = new Set([
  ...targets.map(([name]) => name),
  ...resolvers.flatMap(([tier]) => ["bootstrap", "udp", "tcp", "dot"].map(proto => tier + "." + proto)),
  "free.doh",
]);
const aliases = new Set(["-", "other", ...nodes.map(([, alias]) => alias)]);
const header = z.tuple([z.literal("v2"), z.enum(["windows", "linux", "macos"]),
  z.enum(["wifi", "mobile", "wired", "other", "unknown"])]);
const seconds = z.string().regex(/^\d{1,3}(\.\d{1,7})?$/).transform(s => Math.round(Number(s) * 1000));
const check = z.tuple([
  z.string().refine(value => names.has(value)),
  z.enum(["ok", "missing", "dns", "tcp", "tls", "cert", "http", "timeout", "invalid",
    "wrong-ip", "refused", "pro-refused", "servfail", "nxdomain", "nodata",
    "direct", "free", "pro", "dedicated", "mismatch", "network", "chain-only"]),
  z.string().refine(value => aliases.has(value)),
  z.string().regex(/^(000|[1-5]\d\d)$/).transform(Number),
  seconds, seconds, seconds, seconds,
  z.enum(["yes", "no", "-"]),
]).transform(([name, result, node, status, dns, tcp, tls, first, ipv6]) =>
  ({ name, result, node, status, dns, tcp, tls, first, ipv6 }));

// Only fixed fields cross the trust boundary. Never store raw script output.
export const diagnosticReport = z.string().max(8192).transform(s => s.trimEnd().split(/\r?\n/).map(line => line.split("|")))
  .pipe(z.tuple([header], check))
  .transform(([[, os, network], ...checks]) => ({ version: 2, os, network, checks }))
  .refine(({ checks }) => checks.length > 0 && checks.length === new Set(checks.map(c => c.name)).size);

export type DiagnosticReport = z.infer<typeof diagnosticReport>;
export const reportId = /^PV-[A-F0-9]{16}$/;
