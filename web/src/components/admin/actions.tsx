"use client";

import { useRouter } from "next/navigation";
import { useEffect, useState, type ReactNode } from "react";
import { CopyField } from "@/components/CopyButton";
import type { AdminAction, AdminActionResult } from "@/lib/admin-actions";
import { NODE_KINDS } from "@/lib/admin-constants";

/** Клиентские действия админ-панели: один POST /api/admin/action, после успеха — router.refresh(). */

async function callAction(input: AdminAction): Promise<AdminActionResult> {
  const res = await fetch("/api/admin/action", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(input), cache: "no-store" });
  const data = (await res.json().catch(() => ({}))) as Partial<AdminActionResult> & { ok?: boolean; message?: string };
  if (!res.ok || data.ok === false) throw new Error(data.message || `Ошибка ${res.status}`);
  return { message: data.message ?? "Готово.", reveal: data.reveal, profile: data.profile, topup: data.topup };
}

function useAdminAction() {
  const router = useRouter();
  const [busy, setBusy] = useState(false);
  const [result, setResult] = useState<AdminActionResult | null>(null);
  const [error, setError] = useState<string | null>(null);
  async function run(input: AdminAction) {
    setBusy(true);
    setError(null);
    setResult(null);
    try {
      const r = await callAction(input);
      setResult(r);
      if (input.action !== "user.topup_preview") router.refresh();
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(false);
    }
  }
  return { busy, result, error, run, reset: () => setResult(null) };
}

function Outcome({ result, error }: { result: AdminActionResult | null; error: string | null }) {
  if (error) return <div className="mt-2 rounded-lg border border-err bg-err-bg px-3 py-2 text-sm text-err" role="alert">{error}</div>;
  if (!result) return null;
  return (
    <div className="mt-2 grid gap-2 rounded-lg border border-ok bg-ok-bg px-3 py-2 text-sm" role="status">
      <span className="text-ok">{result.message}</span>
      {result.reveal ? <CopyField label={result.reveal.label} value={result.reveal.value} /> : null}
    </div>
  );
}

export function ActionButton({
  action,
  children,
  confirm,
  variant = "secondary",
  small = true,
  className = "",
}: {
  action: AdminAction;
  children: ReactNode;
  confirm?: string;
  variant?: "primary" | "secondary" | "danger";
  small?: boolean;
  className?: string;
}) {
  const a = useAdminAction();
  const base = variant === "primary" ? "btn-primary" : variant === "danger" ? "btn-secondary !border-err !text-err" : "btn-secondary";
  const size = small ? "!px-3 !py-1.5 !text-xs" : "";
  return (
    <div className={className}>
      <button
        type="button"
        className={`${base} ${size}`}
        disabled={a.busy}
        onClick={() => {
          if (confirm && !window.confirm(confirm)) return;
          void a.run(action);
        }}
      >
        {children}
      </button>
      <Outcome result={a.result} error={a.error} />
    </div>
  );
}

const input = "rounded-lg border border-line bg-bg px-3 py-1.5 text-base text-ink outline-none focus:border-accent sm:text-sm";

export function GrantForm({ userId }: { userId: string }) {
  const a = useAdminAction();
  const [days, setDays] = useState("30");
  return (
    <form
      className="grid grid-cols-1 gap-2"
      onSubmit={(e) => {
        e.preventDefault();
        void a.run({ action: "user.grant", userId, days: Number(days) });
      }}
    >
      <div className="flex flex-wrap items-center gap-2">
        <label className="flex items-center gap-2 text-sm">
          Дней
          <input type="number" min={1} max={3660} value={days} onChange={(e) => setDays(e.target.value)} className={`${input} w-24`} />
        </label>
        <button type="submit" className="btn-primary !px-3 !py-2 !text-xs sm:!py-1.5" disabled={a.busy}>
          Выдать / продлить Pro
        </button>
        <span className="w-full text-xs text-mute sm:w-auto">30 дней = календарный месяц; срок добавляется к текущему, если он не истёк.</span>
      </div>
      <Outcome result={a.result} error={a.error} />
    </form>
  );
}

export function ProTopupRepair({ userId, email }: { userId: string; email: string }) {
  const { busy, result, error, run, reset } = useAdminAction();
  const preview = result?.topup;
  return (
    <div className="mt-4 border-t border-line pt-4 text-sm" aria-busy={busy}>
      {preview ? (
        <div className="grid gap-3 rounded-lg border border-line bg-bg p-3">
          <div role="status" className="break-words">
            <strong>{email}</strong> · {result.message}
          </div>
          <dl className="m-0 grid gap-2 sm:grid-cols-3">
            <div><dt className="text-xs text-mute">Доступ сейчас до</dt><dd className="m-0">{preview.currentEnd}</dd></div>
            <div><dt className="text-xs text-mute">Старая подписка оплачена до</dt><dd className="m-0">{preview.paidUntil}</dd></div>
            <div><dt className="text-xs text-mute">После переноса до</dt><dd className="m-0 font-semibold text-ok">{preview.correctedEnd}</dd></div>
          </dl>
          <div className="grid gap-1 break-all text-xs text-mute">
            {preview.topups.map((id) => <div key={id}>Разовое продление · <code>{id}</code></div>)}
            <div>Новая подписка · <code>{preview.invoice}</code></div>
          </div>
          <p className="m-0 text-xs">Старая подписка будет закрыта. График списаний в Lava останется прежним.</p>
          <div className="flex flex-wrap gap-2">
            <button type="button" className="btn-primary !px-3 !py-1.5 !text-xs" disabled={busy}
              onClick={() => void run({ action: "user.topup_apply", userId, revision: preview.revision })}>
              Перенести остаток Pro
            </button>
            <button type="button" className="btn-secondary !px-3 !py-1.5 !text-xs" disabled={busy} onClick={reset}>Отмена</button>
          </div>
        </div>
      ) : (
        <>
          <div className="flex flex-wrap items-center gap-2">
            <button type="button" className="btn-secondary !px-3 !py-1.5 !text-xs" disabled={busy}
              onClick={() => void run({ action: "user.topup_preview", userId })}>
              {busy ? "Обработка…" : "Проверить top-up Pro"}
            </button>
            <span className="text-xs text-mute">Проверить, учтено ли разовое продление при повторной покупке Pro.</span>
          </div>
          <Outcome result={result} error={error} />
        </>
      )}
    </div>
  );
}

export function AddNodeForm() {
  const a = useAdminAction();
  const [name, setName] = useState("");
  const [kind, setKind] = useState<string>("pro_worker");
  const [ip, setIp] = useState("");
  return (
    <form
      className="grid grid-cols-1 gap-2"
      onSubmit={(e) => {
        e.preventDefault();
        void a.run({ action: "node.add", name: name.trim(), kind, ip: ip.trim() || undefined });
      }}
    >
      <div className="grid grid-cols-1 gap-2.5 sm:flex sm:flex-wrap sm:items-end sm:gap-2">
        <label className="grid gap-1 text-xs text-mute">
          Имя
          <input value={name} onChange={(e) => setName(e.target.value)} placeholder="pro-worker-2" required className={`${input} w-full sm:w-40`} />
        </label>
        <label className="grid gap-1 text-xs text-mute">
          Тип
          <select value={kind} onChange={(e) => setKind(e.target.value)} className={`${input} w-full sm:w-40`}>
            {NODE_KINDS.map((k) => (
              <option key={k} value={k}>
                {k}
              </option>
            ))}
          </select>
        </label>
        <label className="grid gap-1 text-xs text-mute">
          IP (необязательно)
          <input value={ip} onChange={(e) => setIp(e.target.value)} placeholder="203.0.113.10" className={`${input} w-full sm:w-40`} />
        </label>
        <button type="submit" className="btn-primary w-full !px-3 !py-2 !text-xs sm:w-auto sm:!py-1.5" disabled={a.busy}>
          Зарегистрировать ноду
        </button>
      </div>
      <Outcome result={a.result} error={a.error} />
    </form>
  );
}

export function NodeMaxClientsForm({ defaultMaxClients }: { defaultMaxClients: number }) {
  const a = useAdminAction();
  const [maxClients, setMaxClients] = useState(String(defaultMaxClients));
  return (
    <form
      className="grid grid-cols-1 gap-2"
      onSubmit={(e) => {
        e.preventDefault();
        void a.run({ action: "settings.node_max_clients", maxClients: Number(maxClients) });
      }}
    >
      <div className="flex flex-wrap items-end gap-2">
        <label className="grid w-full gap-1 text-xs text-mute sm:w-auto">
          Глобальный порог клиентов на ноду (5 мин)
          <input
            type="number"
            min={1}
            max={100000}
            value={maxClients}
            onChange={(e) => setMaxClients(e.target.value)}
            required
            className={`${input} w-full sm:w-44`}
          />
        </label>
        <button type="submit" className="btn-primary w-full !px-3 !py-2 !text-xs sm:w-auto sm:!py-1.5" disabled={a.busy}>
          Сохранить порог
        </button>
        <span className="text-xs text-mute">
          Используется, если в конфигурации кластера не задан max_clients у воркера, пула или кластера.
        </span>
      </div>
      <Outcome result={a.result} error={a.error} />
    </form>
  );
}

export function DedicatedGrant({userId,locations}:{userId:string;locations:{id:string;name:string}[]}) {
  const a=useAdminAction();
  return <form className="grid gap-3" onSubmit={e=>{
    e.preventDefault();
    const form=new FormData(e.currentTarget);
    const provision=form.has("provision");
    if (provision && !window.confirm("Поставить создание платного VPS в очередь?")) return;
    void a.run({action:"dedicated.grant",userId,days:Number(form.get("days")),location:String(form.get("location")??""),provision});
  }}>
    <div className="flex flex-wrap items-center gap-3">
      <label>Дней <input className={input+" w-24"} name="days" type="number" min={1} max={3660} defaultValue={30} required/></label>
      <select className={input} name="location" aria-label="Страна">
        <option value="">Выбор страны в кабинете</option>
        {locations.map(l=><option value={l.id} key={l.id}>{l.name}</option>)}
      </select>
      <button className="btn-primary !text-sm" disabled={a.busy}>Выдать / продлить Dedicated</button>
    </div>
    {locations.length ? <label><input type="checkbox" name="provision"/> Создать сервер сразу в выбранной стране</label>
      : <small>Локации пока не настроены. Доступ откроется без заказа VPS.</small>}
    <Outcome result={a.result} error={a.error}/>
  </form>;
}

export function DedicatedProgressRefresh() {
  const router = useRouter();
  useEffect(() => {
    const timer = window.setInterval(() => {
      if (!document.hidden) router.refresh();
    }, 10_000);
    return () => window.clearInterval(timer);
  }, [router]);
  return null;
}

function previousVpsNotice(ip: string, external: boolean) {
  return external
    ? `После переключения переустановите ОС на прежнем VPS ${ip} вручную. Аренда продолжится.`
    : `После переключения CP запросит переустановку Ubuntu на ${ip}, установит SSH-ключ Dedicated и отключит вход по паролю. Диск прежнего VPS будет стёрт, аренда продолжится.`;
}

export function ExternalDedicatedForm({ id, current, ip, external }: {
  id: string; current: string | null; ip: string; external: boolean;
}) {
  const [address, setAddress] = useState("");
  const a = useAdminAction();
  const next = address.trim();
  const valid = /^(?:[0-9]{1,3}\.){3}[0-9]{1,3}$/.test(next) &&
    next.split(".").every(octet => String(Number(octet)) === octet && Number(octet) <= 255) && next !== ip;
  const notice = current ? previousVpsNotice(ip, external) : "";
  return (
    <details className="mt-4 border-t border-line pt-4">
      <summary className="cursor-pointer font-medium">{current ? "Заменить на внешний VPS" : "Подключить внешний VPS"}</summary>
      <form className="mt-3 grid gap-2" onSubmit={event => {
        event.preventDefault();
        if (!valid || a.busy || a.result) return;
        if (!window.confirm(`Настроить внешний VPS ${next} по SSH? Будут установлены DNS и nginx, вход по паролю отключится. ${notice}`)) return;
        void a.run({ action: "dedicated.external", id, current, ip: next });
      }}>
        <p className="text-sm">Нужен отдельный VPS с чистой Ubuntu 24.04 и входом по ключу Free или Pro на порту 22. Аренду оплачиваете у своего хостера.</p>
        <div className="flex flex-wrap items-end gap-2">
          <label className="grid gap-1 text-sm">Публичный IPv4 нового VPS
            <input className={input} required autoComplete="off" placeholder="203.0.113.10" value={address}
              onChange={event => setAddress(event.target.value)} disabled={a.busy || !!a.result} />
          </label>
          <button className="btn-secondary !px-3 !py-2 !text-sm" disabled={!valid || a.busy || !!a.result}>
            {a.busy ? "Отправляем…" : current ? "Заменить сервер по IP" : "Подключить сервер по IP"}
          </button>
        </div>
        {next && !valid && <p className="text-sm text-err">Введите корректный IPv4, отличный от текущего адреса.</p>}
        {current && <p className="text-sm">Профили и привязки сохранятся. {notice}</p>}
        <Outcome result={a.result} error={a.error}/>
      </form>
    </details>
  );
}

export function ReplaceDedicatedForm({ id, current, ip, locations, external = false }: {
  external?: boolean;
  id: string;
  current: string;
  ip: string;
  locations: { id: string; name: string }[];
}) {
  const [location, setLocation] = useState("");
  const selected = locations.find(l => l.id === location);
  const a = useAdminAction();
  return (
    <form className="mt-4 grid gap-2 border-t border-line pt-4" onSubmit={event => {
      event.preventDefault();
      if (!selected || a.busy || a.result) return;
      if (!window.confirm(`Заказать VPS в локации «${selected.name}» за 2,98 € с автопродлением? ${previousVpsNotice(ip, external)}`)) return;
      void a.run({ action: "dedicated.replace", id, current, location });
    }}>
      <div className="flex flex-wrap items-end gap-2">
        <label className="grid gap-1 text-sm">Новая локация
          <select className={input} required value={location} disabled={a.busy || !!a.result || !locations.length}
            onChange={event => setLocation(event.target.value)}>
            <option value="">{locations.length ? "Выберите страну" : "Нет доступных локаций"}</option>
            {locations.map(l => <option key={l.id} value={l.id}>{l.name}</option>)}
          </select>
        </label>
        <button className="btn-secondary !px-3 !py-2 !text-sm" disabled={!selected || a.busy || !!a.result}>
          {a.busy ? "Отправляем…" : "Заменить сервер"}
        </button>
      </div>
      <p className="text-sm">
        Новый VPS в NetGrid стоит 2,98 € в месяц. {previousVpsNotice(ip, external)} Профили и привязки сохранятся.
      </p>
      <Outcome result={a.result} error={a.error} />
    </form>
  );
}

export function DedicatedProfileAccess({ userId, profileId }: { userId: string; profileId: string }) {
  const [profile, setProfile] = useState<AdminActionResult["profile"]>();
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  useEffect(() => {
    if (!profile) return;
    const timer = window.setTimeout(() => setProfile(undefined), 60_000);
    return () => window.clearTimeout(timer);
  }, [profile]);

  async function toggle() {
    if (profile) {
      setProfile(undefined);
      return;
    }
    setError("");
    setBusy(true);
    try {
      const result = await callAction({ action: "dedicated.profile", userId, profileId });
      setProfile(result.profile);
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(false);
    }
  }
  function download() {
    if (!profile) return;
    const file = new Blob([profile.mobileconfig], { type: "application/x-apple-aspen-config" });
    const link = document.createElement("a");
    link.href = URL.createObjectURL(file);
    link.download = "pereval-dedicated.mobileconfig";
    link.click();
    window.setTimeout(() => URL.revokeObjectURL(link.href), 1000);
  }
  return (
    <div className="grid min-w-0 gap-2">
      <button className="btn-secondary w-fit !px-3 !py-1.5 !text-xs" type="button" disabled={busy}
        aria-expanded={!!profile} onClick={toggle}>
        {busy ? "Загрузка…" : profile ? "Скрыть токен и адреса" : "Показать токен и адреса"}
      </button>
      {error && <span className="text-sm text-err" role="alert">{error}</span>}
      {profile && (
        <>
          <CopyField label="Токен" value={profile.dot.split(".")[0]!} />
          <CopyField label="DoH" value={profile.doh} />
          <CopyField label="DoT" value={profile.dot} />
          <div className="flex flex-wrap items-center gap-2">
            <button type="button" className="btn-secondary !px-3 !py-1.5 !text-xs" onClick={download}>Скачать профиль для Apple</button>
            <span className="text-xs text-mute">Адреса скроются через минуту. Просмотр записан в журнал.</span>
          </div>
        </>
      )}
    </div>
  );
}
