"use client";

import { useRouter } from "next/navigation";
import { useState } from "react";
import type { Preview, Source } from "@/lib/domain-registry";

const field = "rounded-lg border border-line bg-transparent px-3 py-2";
type Revision = { id: string; source: Source; version: number; current: boolean; info: string };

export function Registry({ names, history }: { names: Record<Source, string>; history: Revision[] }) {
  const router = useRouter();
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState("");
  const [draft, setDraft] = useState<{ title: string; report: Preview }>();
  const [confirmed, setConfirmed] = useState(false);
  const report = draft?.report;

  async function request(url: string, body: BodyInit, title?: string) {
    setBusy(true);
    setMessage("");
    if (title) { setDraft(undefined); setConfirmed(false); }
    try {
      const res = await fetch(url, { method: "POST", body, headers: { "Content-Type": title ? "text/plain" : "application/json" } });
      if (res.status === 413) throw new Error("Максимальный размер файла — 50 МБ.");
      const data = await res.json();
      if (!data.ok) throw new Error(data.message || "Ошибка обработки.");
      if (title) setDraft({ title, report: data.report });
      else { setDraft(undefined); setMessage(data.message); router.refresh(); }
    } catch (e) { setMessage(e instanceof Error ? e.message : "Ошибка загрузки."); }
    finally { setBusy(false); }
  }

  const endpoint = "/api/admin/domains/preview?";
  return <>
    <fieldset disabled={busy} className="grid min-w-0 gap-4 md:grid-cols-2">
      <form className="card grid min-w-0 gap-3" onSubmit={e => {
        e.preventDefault();
        const form = new FormData(e.currentTarget);
        const file = form.get("file") as File;
        const source = form.get("source") as Source;
        const mode = String(form.get("mode"));
        void request(endpoint + new URLSearchParams({source, mode}), file,
          [names[source], mode === "append" ? "Дополнение" : "Замена", file.name].join(" · "));
      }}>
        <h3 className="m-0">Загрузить список</h3>
        <select aria-label="Источник" className={field} name="source">
          {Object.entries(names).map(([k,v]) => <option key={k} value={k}>{v}</option>)}
        </select>
        <select aria-label="Режим" className={field} name="mode">
          <option value="append">Дополнить список</option><option value="replace">Заменить список целиком</option>
        </select>
        <small>TXT до 50 МБ, UTF-8. Один домен на строку. Комментарии начинаются с #.</small>
        <input required className="min-w-0 max-w-full" type="file" accept=".txt" name="file" />
        <button className="btn-primary">Проверить файл</button>
      </form>
      <div className="card grid content-start gap-4">
        <h3 className="m-0">Проверить домен</h3>
        <form className="flex flex-wrap gap-2" onSubmit={e => {
          e.preventDefault();
          void request("/api/admin/action", JSON.stringify({action:"blocklist.check", domain:new FormData(e.currentTarget).get("domain")}));
        }}>
          <input required name="domain" placeholder="example.org" className={field}/><button className="btn-secondary">Найти</button>
        </form>
        <h3 className="m-0">Внутренний список</h3>
        <form className="grid gap-2" onSubmit={e => {
          e.preventDefault();
          const form = new FormData(e.currentTarget);
          const domain = String(form.get("domain"));
          const mode = String(form.get("mode"));
          void request(endpoint + "source=manual&mode=" + mode, domain, (mode === "append" ? "Добавить " : "Снять запрет для ") + domain);
        }}>
          <input required name="domain" placeholder="example.org" className={field}/>
          <select className={field} aria-label="Действие" name="mode"><option value="append">Добавить запрет</option><option value="remove">Снять запрет</option></select>
          <button className="btn-secondary">Проверить изменение</button>
        </form>
      </div>
    </fieldset>
    <div role="status" className="break-words">{busy ? "Обработка…" : message}</div>
    {draft && report && <article className="card grid gap-3 break-words">
      <h3 className="m-0">{draft.title}</h3>
      <div>Строк {report.lines} · Дубликатов {report.duplicates} · Всего после публикации {report.total}</div>
      <strong>Добавится {report.added} · Снимется {report.removed} · Затронуто сервисов Dedicated {report.affected}</strong>
      {report.invalid > 0 && <div>Ошибок {report.invalid}. Номера строк (до 100) — {report.errors.join(", ")}</div>}
      {report.conflicts.length > 0 && <details><summary>Пересечения Free и Pro ({report.conflicts.length})</summary>{report.conflicts.join(", ")}</details>}
      {report.blocked ? <p>Публикация невозможна. Проверьте содержимое файла.</p> :
        report.large && <label><input type="checkbox" checked={confirmed} onChange={e=>setConfirmed(e.target.checked)}/> Подтверждаю снятие более 20% ограничений источника</label>}
      <div className="flex flex-wrap gap-3">
        <button className="btn-primary" disabled={busy || report.blocked || (report.large && !confirmed)}
          onClick={()=>request("/api/admin/action", JSON.stringify({action:"blocklist.publish",id:report.id,confirmLarge:confirmed}))}>Применить изменения</button>
        <button className="btn-secondary" disabled={busy} onClick={()=>setDraft(undefined)}>Отмена</button>
      </div>
    </article>}
    <section className="card"><h3>Последние публикации</h3>
      {!history.length && <p>Нет опубликованных списков.</p>}
      {history.map(h => <div key={h.id} className="flex flex-wrap items-center justify-between gap-2 border-t border-line py-3">
        <div>{names[h.source]} · Версия {h.version}<div className="text-sm text-mute">{h.info}</div></div>
        {h.current ? "Действует" : <button className="btn-secondary" disabled={busy} onClick={()=>
          request(endpoint + new URLSearchParams({source:h.source,mode:"rollback",revision:h.id}), "", names[h.source]+" · Откат к версии "+h.version)}>Проверить откат</button>}
      </div>)}
    </section>
  </>;
}
