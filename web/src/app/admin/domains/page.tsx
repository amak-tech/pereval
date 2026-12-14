import { requireAdminPage } from "@/lib/admin-auth";
import { sql } from "@/lib/db/client";
import { registryOverview, sources, type Source } from "@/lib/domain-registry";
import { Registry } from "./Registry";

export default async function DomainsPage() {
  await requireAdminPage();
  const overview = await registryOverview();
  const history = await sql()`select id,source_id,published_version,author,mode,created_at,report
    from domain_blocklist_imports where published_version is not null order by created_at desc limit 50`;
  return <>
    <div><h2 className="m-0">Ограничения доменов</h2>
      <p className="text-mute">Домен и его поддомены ограничены, пока хотя бы один источник содержит запрет.</p>
      {overview.some(s => s.key !== "manual" && !s.version) &&
        <p role="alert">Для добавления пользовательских доменов нужны обе выгрузки.</p>}
    </div>
    <div className="grid gap-3 md:grid-cols-3">
      {overview.map(s => <article key={s.key} className="card min-w-0">
        <h3 className="m-0 text-base">{s.label}</h3>
        {s.key !== "manual" && <p className="text-sm">
          {s.key === "rkn" ? <a href="https://antifilter.download/list/domains.lst">Antifilter · неофициальная выгрузка</a> :
            <a href="https://mininform.gov.by/ru/respublikanskiy-spisok-ekstremistskikh-materialov-ru/">Мининформ · только домены из списка экстремистских материалов</a>}
          <br />{s.checked ? "Проверено " + s.checked.toLocaleString("ru-RU") : "Ежедневное обновление"}
          {s.failed && <strong role="alert"> · Ошибка обновления</strong>}
        </p>}
        <strong className="text-2xl">{s.total.toLocaleString("ru-RU")}</strong>
        <div className="text-sm text-mute">{s.published ? `Версия ${s.version} · ${s.published.toLocaleDateString("ru-RU")}` : "Нет загрузок"}</div>
        {s.conflicts.length > 0 && <details><summary>Пересечения при импорте ({s.conflicts.length})</summary>
          <p className="break-all text-sm">{s.conflicts.join(", ")}</p></details>}
      </article>)}
    </div>
    <Registry names={sources} history={history.map(h => ({
      id: String(h.id), source: h.source_id as Source, version: Number(h.published_version),
      current: overview.some(s => s.key === h.source_id && s.version === h.published_version),
      info: `${new Date(h.created_at).toLocaleString("ru-RU")} · ${h.author} · +${h.report.added} −${h.report.removed}`,
    }))} />
  </>;
}
