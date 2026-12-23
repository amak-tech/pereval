import Link from "next/link";
import { count, desc, eq } from "drizzle-orm";
import { requireAdminPage } from "@/lib/admin-auth";
import { db, schema } from "@/lib/db/client";
import type { LavaMailStatus } from "@/lib/db/schema";
import { getSetting } from "@/lib/settings";
import { ActionButton } from "@/components/admin/actions";
import { Card, Table, Pager, fmtDt, pageNum, str } from "@/components/admin/ui";

export const metadata = { title: "Платежи из почты" };
const labels: Record<LavaMailStatus, string> = {
  pending: "В очереди", processing: "Сверка", retry: "Ожидает повтора", completed: "Зачислено",
  duplicate: "Уже учтено", review: "Нужна проверка",
};

export default async function LavaMailPage({ searchParams }: { searchParams: Promise<Record<string, string | string[] | undefined>> }) {
  await requireAdminPage();
  const sp = await searchParams;
  const page = pageNum(sp.page);
  const review = str(sp.review) === "1";
  const t = schema.lavaMailEvents;
  const where = review ? eq(t.status, "review") : undefined;
  const [health, [total], rows] = await Promise.all([
    getSetting<{ lastOk?: string; failedSince?: string }>("lava_mail_health"),
    db().select({ n: count() }).from(t).where(where),
    db().select().from(t).where(where).orderBy(desc(t.receivedAt)).limit(30).offset((page - 1) * 30),
  ]);
  const base = "/admin/billing/lava-mail";
  return <Card title="Платежи из почты" actions={<Link href="/admin/billing">К биллингу</Link>}>
    <div className="mb-4 flex flex-wrap justify-between gap-3 text-sm">
      <div>Последняя проверка IMAP · {fmtDt(health?.lastOk)}
        {health?.failedSince && <p className="text-err">Ошибка IMAP с {fmtDt(health.failedSince)}</p>}
      </div>
      <Link href={review ? base : base + "?review=1"}>{review ? "Все письма" : "Только требующие проверки"}</Link>
    </div>
    <Table head={["Получено", "Покупатель", "По письму", "Продажа", "Результат", "Попытки", "Действия"]} empty="Нет писем по этому фильтру.">
      {rows.map(row => <tr key={row.id}>
        <td>{fmtDt(row.receivedAt)}</td>
        <td className="break-all">{row.email ?? "—"}</td>
        <td>{row.amount} {row.currency}</td>
        <td>{row.invoiceId && <a href={`https://app.lava.top/my-sales?record=${encodeURIComponent(row.invoiceId)}`} target="_blank" rel="noreferrer">{row.invoiceId.slice(0, 8)} ↗</a>}</td>
        <td>{labels[row.status]}
          {row.error && <div className="text-xs text-err">{row.error}</div>}
          {row.status === "retry" && <div className="text-xs">Повтор {fmtDt(row.nextAttemptAt)}</div>}
          {row.processedAt && <div className="text-xs text-mute">{fmtDt(row.processedAt)}</div>}
        </td>
        <td>{row.attempts}</td>
        <td>{row.invoiceId && ["review", "retry"].includes(row.status) &&
          <ActionButton action={{ action: "lava_mail.retry", id: row.id }} confirm="Повторить сверку и зачислить платёж, если Lava подтвердит покупку Pro?">Сверить</ActionButton>}</td>
      </tr>)}
    </Table>
    <Pager page={page} total={total?.n ?? 0} base={base} params={review ? { review: "1" } : {}} pageSize={30} />
  </Card>;
}
