import Link from "next/link";
import { requireAdminPage } from "@/lib/admin-auth";
import { Card, Table, fmtDt, pageNum, str } from "@/components/admin/ui";
import { getBlockWatchStatus } from "@/jobs/blockwatch";
import { readBlockwatchHistory } from "@/jobs/blockwatch-history";
import { monitorPoints, pointLabel } from "@/jobs/blockwatch-plan";
import { tiers } from "@/jobs/node-targets";

export const metadata = { title: "История Blockwatch" };
export const dynamic = "force-dynamic";
const path = "/admin/infra/blockwatch";
const methods = ["HTTPS/443", "TCP/443", "ICMP", "UDP/53", "TCP/53"];
const state = (ok: boolean | null) => ok === null ? "Нет данных" : ok ? "Успех" : "Сбой";
const field = "block mt-1 rounded-md border border-line bg-bg px-2 py-2 w-full text-sm text-fg";
const pointName = (asn: number, city: string) => {
  const match = monitorPoints.find(p => p.asn === asn && p.city === city);
  return match ? pointLabel(match) : city + " · AS" + asn;
};

export default async function HistoryPage({ searchParams }: {searchParams: Promise<Record<string, string | string[] | undefined>>}) {
  await requireAdminPage();
  const q = await searchParams;
  const ip = str(q.ip), tier = str(q.tier), city = str(q.city), result = str(q.result);
  const asn = monitorPoints.find(p => String(p.asn) === str(q.asn))?.asn;
  const method = q.method === "all" ? "all" : methods.find(m => m === q.method) ?? methods[0]!;
  const [{ nodes, page, more, rows, summary }, latest] = await Promise.all([
    readBlockwatchHistory({ ip, tier, asn, city, method: method === "all" ? undefined : method, result, page: pageNum(q.page) }),
    getBlockWatchStatus(),
  ]);
  const quota = latest?.quota;
  const href = (n: number) => path + "?" + new URLSearchParams({ ip, tier, city, result, method, asn: String(asn ?? ""), page: String(n) });
  return <>
    <Link href="/admin/infra" className="text-sm">← Инфраструктура</Link>
    <Card title="Blockwatch · последние 72 часа">
      <p className="m-0 text-sm text-mute">Две точки на узел каждые 30 минут. При наличии квоты и доступности всех точек каждый узел проверяется из восьми точек за два часа. Время указано по Москве.</p>
      {quota && <div className="mt-3 rounded-lg border border-line bg-bg p-3 text-sm">
        <strong>Globalping · {fmtDt(latest.checkedAt)}</strong>
        <div>Остаток перед запуском {quota.limits ? quota.limits.remaining + " из " + quota.limits.limit : "неизвестно"} · запрошено до {quota.requested} проб при бюджете {quota.budget} · пропущено узлов {quota.skipped}</div>
        {quota.limits && quota.limits.reset > 0 && <div>Расчётное время обновления квоты · {fmtDt(new Date(Date.parse(latest.checkedAt) + quota.limits.reset * 1000))}</div>}
        {quota.throttled && <div className="text-warn">Globalping ограничил запросы во время проверки.</div>}
      </div>}
      <form method="get" className="mt-4 grid gap-3 text-xs sm:grid-cols-2 lg:grid-cols-3">
        <label>Тариф<select className={field} name="tier" defaultValue={tier}>
          <option value="">Все тарифы</option>
          {Object.entries(tiers).map(([v, name]) => <option key={v} value={v}>{name}</option>)}
        </select></label>
        <label>Сервер<select className={field} name="ip" defaultValue={ip}>
          <option value="">Все серверы</option>
          {nodes.map(n => <option key={n.tier + n.node + n.ip} value={n.ip}>{n.node} · {n.ip}</option>)}
        </select></label>
        <label>Протокол<select className={field} name="method" defaultValue={method}>
          <option value="all">Все протоколы</option>
          {methods.map(m => <option key={m}>{m}</option>)}
        </select></label>
        <label>Провайдер<select className={field} name="asn" defaultValue={asn ?? ""}>
          <option value="">Все сети</option>
          {[...new Map(monitorPoints.map(p => [p.asn, p.isp]))].map(([n, isp]) => <option value={n} key={n}>{isp} · AS{n}</option>)}
        </select></label>
        <label>Город<select className={field} name="city" defaultValue={city}>
          <option value="">Все города</option>
          {[...new Map(monitorPoints.map(p => [p.city, p.label]))].map(([v, name]) => <option key={v} value={v}>{name}</option>)}
        </select></label>
        <label>Результат в журнале<select className={field} name="result" defaultValue={result}>
          <option value="">Все результаты</option><option value="failed">Сбой</option><option value="missing">Нет данных</option><option value="ok">Успех</option>
        </select></label>
        <div className="flex items-center gap-4 text-sm">
          <button type="submit" className="rounded-md bg-accent px-4 py-2 font-semibold text-bg">Применить</button>
          <Link href={path}>Сбросить</Link>
        </div>
      </form>
    </Card>
    <Card title="Доступность по сетям">
      <Table head={["Точка","Успешно","Сбои","Из них TLS","Нет данных","В среднем"]} empty="Нет измерений по выбранным условиям">
        {summary.map(s => <tr key={s.asn + s.city}>
          <td>{pointName(s.asn, s.city)}</td>
          <td>{s.measured ? s.passed + "/" + s.measured + " · " + Math.round(100 * s.passed / s.measured) + "%" : "—"}</td>
          <td className={s.measured > s.passed ? "text-err" : ""}>{s.measured - s.passed}</td>
          <td>{s.tls}</td><td>{s.total - s.measured}</td><td>{s.avg === null ? "—" : s.avg + " мс"}</td>
        </tr>)}
      </Table>
      <p className="mb-0 text-xs text-mute">Пропуски не входят в долю успехов. Среднее время рассчитано по успешным ответам. При повторе учитывается последний результат.</p>
    </Card>
    <Card title="Журнал измерений">
      <Table head={["Время","Сервер","Сеть","Протокол","Результат","Контроль"]} empty="Нет измерений">
        {rows.map(r => <tr key={r.id}>
          <td>{fmtDt(r.checkedAt)}</td>
          <td>{r.node}<div className="text-xs text-mute">{r.ip}</div></td>
          <td>{pointName(r.asn, r.city)}</td><td>{r.method}</td>
          <td className="break-words">
            <span className={r.ok === null ? "text-mute" : r.ok ? "text-ok" : "text-err"}>{state(r.ok)}</span>
            {r.stage && " · " + r.stage.toUpperCase()}{r.latencyMs !== null && " · " + r.latencyMs + " мс"}
            {r.detail && <div className="text-xs">{r.detail}</div>}
            {r.first && <div className="text-xs text-mute">Первый замер · {r.first.error || state(r.first.ok)}</div>}
          </td>
          <td className="text-xs">
            <div>CP {r.cpHttps === null ? "TCP" : "HTTPS"} · {state(r.cpHttps ?? r.cpReachable)}</div>
            {r.control !== null && <div>Германия · {state(r.control)}</div>}
            {r.closed !== null && <div>{r.closed ? "Окно закрыто" : "Закрытие не подтверждено"}</div>}
          </td>
        </tr>)}
      </Table>
      <nav className="mt-4 flex gap-4 text-sm">
        {page > 1 && <Link href={href(page - 1)}>← Назад</Link>}
        <span>Страница {page}</span>
        {more && <Link href={href(page + 1)}>Вперёд →</Link>}
      </nav>
    </Card>
  </>;
}
