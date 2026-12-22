import { desc, eq, sql } from "drizzle-orm";
import Link from "next/link";
import { requireAdminPage } from "@/lib/admin-auth";
import { db, schema } from "@/lib/db/client";
import { reportId, type DiagnosticReport } from "@/lib/diagnostic-report";
import { Card, Pager, Table, fmtDt, pageNum, str } from "@/components/admin/ui";
import { NetworkSources } from "@/components/NetworkSources";

export const metadata = { title: "Диагностика" };
export const dynamic = "force-dynamic";

const results: Record<DiagnosticReport["checks"][number]["result"], string> = {
  ok: "Ответ получен", missing: "Нет утилиты", dns: "Ошибка DNS", tcp: "Ошибка TCP",
  tls: "Ошибка TLS", cert: "Сертификат", http: "Ошибка HTTP", timeout: "Таймаут",
  invalid: "Некорректный ответ", "wrong-ip": "Другой IP", refused: "REFUSED",
  "pro-refused": "REFUSED без ключа (ожидаемо)", servfail: "SERVFAIL", nxdomain: "NXDOMAIN",
  nodata: "Нет A", direct: "Напрямую", free: "Free", pro: "Pro", dedicated: "Dedicated",
  "chain-only": "DNS верен, имя TLS не проверено",
  mismatch: "IP узла не совпал", network: "Ошибка сети",
};

const pageSize = 20;

async function listReports(requestedPage: number) {
  const reports = schema.diagnosticReports;
  const total = await db().$count(reports);
  const page = Math.min(requestedPage, Math.max(1, Math.ceil(total / pageSize)));
  const rows = await db().select({
    id: reports.id,
    createdAt: reports.createdAt,
    os: sql<string>`${reports.report}->>'os'`,
    network: sql<string>`${reports.report}->>'network'`,
    asn: reports.asn,
    provider: reports.provider,
  }).from(reports)
    .orderBy(desc(reports.createdAt), desc(reports.id))
    .limit(pageSize)
    .offset((page - 1) * pageSize);
  return { rows, total, page };
}

export default async function DiagnosticsPage({ searchParams }: { searchParams: Promise<Record<string, string | string[] | undefined>> }) {
  await requireAdminPage();
  const sp = await searchParams;
  const id = str(sp.id).trim().toUpperCase();
  const [{ rows, total, page }, [row]] = await Promise.all([
    listReports(pageNum(sp.page)),
    reportId.test(id)
      ? db().select().from(schema.diagnosticReports).where(eq(schema.diagnosticReports.id, id)).limit(1)
      : [],
  ]);
  return (
    <Card title="Диагностика с компьютера">
      <form className="flex flex-wrap gap-2" method="get">
        <input type="hidden" name="page" value={page} />
        <input aria-label="ID проверки" placeholder="PV-…" name="id" required maxLength={24}
          defaultValue={id} className="rounded-lg border border-line bg-bg p-2 font-mono" />
        <button className="rounded-lg bg-accent px-4 py-2 text-white">Открыть отчёт</button>
      </form>
      {row ? <>
        <h2 id="report" className="mt-5 text-lg">{row.id} · {fmtDt(row.createdAt)}</h2>
        <p>{row.report.os} · {row.report.network} · {row.asn ? "AS" + row.asn : "ASN неизвестен"} {row.provider}</p>
        <p className="text-sm text-mute">Данные прислал пользователь. Время в мс от начала запроса. Прочерк означает отсутствие замера. HTTP-код подтверждает получение ответа, доступ в приложение проверяйте отдельно.</p>
        <Table head={["Проверка", "Результат", "Узел", "HTTP", "DNS", "TCP", "TLS", "Первый байт", "AAAA"]} empty="Нет замеров">
          {row.report.checks.map(c => <tr key={c.name}>
            <td className="font-mono">{c.name}</td><td>{results[c.result]}</td><td>{c.node}</td>
            {[c.status, c.dns, c.tcp, c.tls, c.first].map((n, i) => <td key={i}>{n || "—"}</td>)}
            <td>{c.ipv6}</td>
          </tr>)}
        </Table>
      </> : id ? <p>Проверка не найдена. Проверьте ID и дату отправки.</p> : null}
      <h2 className="mt-5 text-lg">Последние отчёты</h2>
      <p className="text-sm text-mute">Срок хранения отчётов — 30 дней.</p>
      <Table head={["ID проверки", "Отправлен (МСК)", "ОС", "Сеть", "ASN", "Провайдер"]} empty="Отчётов пока нет.">
        {rows.map(r => (
          <tr key={r.id}>
            <td className="font-mono">
              <Link href={`/admin/diagnostics?page=${page}&id=${r.id}#report`} className="underline">{r.id}</Link>
            </td>
            <td className="whitespace-nowrap">{fmtDt(r.createdAt)}</td>
            <td>{r.os}</td>
            <td>{r.network}</td>
            <td>{r.asn ? "AS" + r.asn : "—"}</td>
            <td>{r.provider || "—"}</td>
          </tr>
        ))}
      </Table>
      <Pager page={page} total={total} pageSize={pageSize} base="/admin/diagnostics" />
      <NetworkSources />
    </Card>
  );
}
