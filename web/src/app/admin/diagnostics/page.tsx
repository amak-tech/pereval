import { eq } from "drizzle-orm";
import { requireAdminPage } from "@/lib/admin-auth";
import { db, schema } from "@/lib/db/client";
import { reportId, type DiagnosticReport } from "@/lib/diagnostic-report";
import { Card, Table, fmtDt } from "@/components/admin/ui";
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

export default async function DiagnosticsPage({ searchParams }: { searchParams: Promise<{ id?: string | string[] }> }) {
  await requireAdminPage();
  const raw = (await searchParams).id;
  const id = typeof raw === "string" ? raw.trim().toUpperCase() : "";
  const [row] = reportId.test(id)
    ? await db().select().from(schema.diagnosticReports).where(eq(schema.diagnosticReports.id, id)).limit(1)
    : [];
  return (
    <Card title="Диагностика с компьютера">
      <form className="flex flex-wrap gap-2" method="get">
        <input aria-label="ID проверки" placeholder="PV-…" name="id" required maxLength={24}
          defaultValue={id} className="rounded-lg border border-line bg-bg p-2 font-mono" />
        <button className="rounded-lg bg-accent px-4 py-2 text-white">Открыть отчёт</button>
      </form>
      {row ? <>
        <h2 className="mt-5 text-lg">{row.id} · {fmtDt(row.createdAt)}</h2>
        <p>{row.report.os} · {row.report.network} · {row.asn ? "AS" + row.asn : "ASN неизвестен"} {row.provider}</p>
        <NetworkSources />
        <p className="text-sm text-mute">Данные прислал пользователь. Время в мс от начала запроса. Прочерк означает отсутствие замера. HTTP-код подтверждает получение ответа, доступ в приложение проверяйте отдельно.</p>
        <Table head={["Проверка", "Результат", "Узел", "HTTP", "DNS", "TCP", "TLS", "Первый байт", "AAAA"]} empty="Нет замеров">
          {row.report.checks.map(c => <tr key={c.name}>
            <td className="font-mono">{c.name}</td><td>{results[c.result]}</td><td>{c.node}</td>
            {[c.status, c.dns, c.tcp, c.tls, c.first].map((n, i) => <td key={i}>{n || "—"}</td>)}
            <td>{c.ipv6}</td>
          </tr>)}
        </Table>
      </> : <p>{id ? "Проверка не найдена. Проверьте ID и дату отправки." : "Введите ID из терминала пользователя."} Срок хранения отчётов — 30 дней.</p>}
    </Card>
  );
}
