"use client";
import { useEffect, useState } from "react";
import { useRouter } from "next/navigation";
import type { Action, dedicatedAccount } from "@/lib/dedicated-account";
import { DeviceSetup } from "@/components/account/DeviceSetup";
import { CopyField } from "@/components/CopyButton";

type Server = NonNullable<Awaited<ReturnType<typeof dedicatedAccount>>>;
type Props = {
  server: Server;
  locations: { id: string; name: string; recommended?: boolean }[];
  limits: Record<string, number | boolean>;
};
const input = "min-w-0 rounded-lg border border-line bg-bg px-3 py-2 text-base focus:border-accent";
const button = "btn-secondary !px-3 !py-2 !text-sm";
const row = "flex flex-wrap items-center gap-2";
const panel = "card grid min-w-0 content-start gap-4";
const state: Record<string, string> = {
  ordering: "Заказываем сервер",
  booting: "Ожидаем запуска",
  installing: "Настраиваем DNS и TLS",
  verifying: "Проверяем подключение",
  pending: "Ожидает создания",
  provisioning: "Подготовка сервера",
  ready: "Сервер готов",
  error: "Требуется проверка",
  suspended: "Приостановлен",
  expired: "Срок закончился",
};
const value = (form: FormData, key: string) => String(form.get(key) ?? "").trim();
const api = "/api/account/dedicated/";

export function Dashboard({ server: s, locations, limits }: Props) {
  const router = useRouter();
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState("");
  const [failure, setFailure] = useState(false);
  const [push, setPush] = useState<{ login: string; key: string }>();
  const [addresses, setAddresses] = useState<{ id: string; doh: string; dot: string }>();
  const [kind, setKind] = useState<"static" | "ddns_host" | "ddns_push">("static");
  const [editing, setEditing] = useState<string>();
  const edit = s.services.find((c) => c.id === editing);
  useEffect(() => {
    if (s.status !== "provisioning" && !(s.ip && s.sync === "pending")) return;
    const timer = setInterval(() => {
      if (!document.hidden) router.refresh();
    }, 5000);
    return () => clearInterval(timer);
  }, [router, s.ip, s.status, s.sync]);
  async function run(action: Action, form?: HTMLFormElement) {
    setBusy(true);
    setMessage("");
    setFailure(false);
    try {
      const res = await fetch(api + action.action.split(".")[0], {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(action),
      });
      const result = await res.json();
      if (!result.ok) throw new Error(result.message);
      if (result.key) setPush({ login: result.login, key: result.key });
      if (action.action === "ips.remove") setPush(undefined);
      if (action.action.startsWith("profiles.")) setAddresses(undefined);
      if (action.action === "services.save") setEditing(undefined);
      form?.reset();
      setMessage("Изменения сохранены.");
      router.refresh();
    } catch (e) {
      setFailure(true);
      setMessage(e instanceof Error ? e.message : "Не удалось сохранить изменения.");
    } finally {
      setBusy(false);
    }
  }
  async function show(id: string) {
    if (addresses?.id === id) {
      setAddresses(undefined);
      return;
    }
    setBusy(true);
    try {
      const r = await fetch(api + "profiles?id=" + encodeURIComponent(id), { cache: "no-store" });
      const data = await r.json();
      if (!data.ok) throw new Error(data.message);
      setAddresses({ id, doh: data.doh, dot: data.dot });
    } catch (e) {
      setFailure(true);
      setMessage(e instanceof Error ? e.message : "Не удалось загрузить адреса.");
    } finally {
      setBusy(false);
    }
  }
  const sync = s.sync === "applied" ? "Настройки применены" : s.sync === "failed" ? "Ошибка применения" : "Ожидаем применения";
  return (
    <div className="grid gap-5">
      <section className={panel}>
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div>
            <p className="eyebrow m-0">{locations.find((l) => l.id === s.location)?.name || s.location || "Ваш сервер"}</p>
            <h2 className="m-0">{s.until ? state[s.status] : "Подписка неактивна"}</h2>
          </div>
          <div>{s.until && "Доступ до " + new Date(s.until).toLocaleDateString("ru-RU", { timeZone: "Europe/Minsk" })}</div>
        </div>
        {s.status === "provisioning" && <p role="status">{state[s.phase]}</p>}
        {s.ip && s.until && (
          <>
            <CopyField label="IPv4 для роутера" value={s.ip} />
            <p className="m-0 text-sm text-mute">
              Сначала привяжите внешний IP вашей сети ниже. Затем укажите адрес сервера в настройках DNS роутера.
            </p>
            <div className={row}>
              {sync} ·{" "}
              {s.lastSeen && "Последняя связь " + new Date(s.lastSeen).toLocaleString("ru-RU", { timeZone: "Europe/Minsk" })}
              <button className={button} onClick={() => router.refresh()}>
                Проверить состояние
              </button>
              <button
                className={button}
                disabled={busy}
                onClick={() => {
                  if (confirm("Перезагрузить сервер? DNS временно перестанет отвечать.")) void run({ action: "reboot" });
                }}
              >
                Перезагрузить
              </button>
              <button className={button} disabled={busy} onClick={() => run({ action: "resync" })}>
                Синхронизировать
              </button>
            </div>
          </>
        )}
        {s.until &&
          s.status === "pending" &&
          (locations.length ? (
            <form
              className={row}
              onSubmit={(e) => {
                e.preventDefault();
                void run({ action: "create", location: value(new FormData(e.currentTarget), "location") });
              }}
            >
              <select
                className={input}
                name="location"
                aria-label="Страна сервера"
                defaultValue={s.location || locations.find((l) => l.recommended)?.id}
              >
                {locations.map((l) => (
                  <option key={l.id} value={l.id}>
                    {l.name}
                  </option>
                ))}
              </select>
              <button disabled={busy} className="btn-primary">
                Создать сервер
              </button>
            </form>
          ) : (
            <p className="m-0 text-mute">Локации пока недоступны. Можно заранее настроить профили и сервисы.</p>
          ))}
      </section>
      {message && (
        <div
          role="status"
          className={
            "fixed bottom-4 left-1/2 z-50 w-max max-w-[90vw] -translate-x-1/2 rounded-xl border p-3 shadow-lg " +
            (failure ? "bg-err-bg text-err" : "bg-ok-bg text-ok")
          }
        >
          {message}{" "}
          <button onClick={() => setMessage("")} aria-label="Закрыть">
            ×
          </button>
        </div>
      )}
      {s.until && (
        <fieldset disabled={busy} className="grid min-w-0 gap-5 lg:grid-cols-2">
          <section className={panel}>
            <h2 className="m-0 text-xl">
              Профили · {s.profiles.length}/{limits.max_profiles}
            </h2>
            {!s.secureReady && <small>Адреса DoH, DoT и профили Apple появятся после настройки домена и сертификата.</small>}
            {s.profiles.map((p) => (
              <div key={p.id} className="grid gap-2 border-t border-line pt-3">
                <form
                  className={row}
                  onSubmit={(e) => {
                    e.preventDefault();
                    void run({ action: "profiles.rename", id: p.id, label: value(new FormData(e.currentTarget), "label") });
                  }}
                >
                  <input
                    className={input + " flex-1"}
                    aria-label="Название профиля"
                    name="label"
                    defaultValue={p.label}
                    required
                    maxLength={60}
                  />
                  <button className={button}>Переименовать</button>
                </form>
                <div className={row}>
                  {s.secureReady && (
                    <button type="button" className={button} aria-expanded={addresses?.id === p.id} onClick={() => show(p.id)}>
                      {addresses?.id === p.id ? "Скрыть настройки" : "Настроить устройство"}
                    </button>
                  )}
                  <button
                    className={button}
                    onClick={() => {
                      if (confirm("Выпустить новые адреса? Предыдущие адреса временно продолжат работу."))
                        void run({ action: "profiles.rotate", id: p.id });
                    }}
                  >
                    Перевыпустить
                  </button>
                  <button
                    className="text-sm text-err"
                    onClick={() => {
                      if (confirm("Отозвать профиль «" + p.label + "»?")) void run({ action: "profiles.revoke", id: p.id });
                    }}
                  >
                    Отозвать
                  </button>
                </div>
                {p.lastSeen && (
                  <small>Активность {new Date(p.lastSeen).toLocaleString("ru-RU", { timeZone: "Europe/Minsk" })}</small>
                )}
                {s.secureReady && addresses?.id === p.id && (
                  <DeviceSetup
                    profile={p.label}
                    dns={{ dohUrl: addresses.doh, dotHost: addresses.dot, dnsIp: s.ip }}
                    appleUrl={api + "mobileconfig?id=" + encodeURIComponent(p.id)}
                  />
                )}
              </div>
            ))}
            <form
              className={row}
              onSubmit={(e) => {
                e.preventDefault();
                void run({ action: "profiles.add", label: value(new FormData(e.currentTarget), "label") }, e.currentTarget);
              }}
            >
              <input
                name="label"
                required
                maxLength={60}
                placeholder="Телефон, планшет…"
                aria-label="Новый профиль"
                className={input + " flex-1"}
              />
              <button className={button}>Создать профиль</button>
            </form>
          </section>
          <section className={panel}>
            <h2 className="m-0 text-xl">
              IP и DDNS · {s.ips.length}/{limits.max_bound_ips}
            </h2>
            {s.ips.map((b) => (
              <div key={b.id} className={row}>
                <span className="flex-1 break-all">
                  {b.hostname || (b.kind === "ddns_push" ? "DynDNS2" : "")} {b.ip || "Ожидаем адрес"}
                </span>
                <button
                  className={button}
                  onClick={() => {
                    if (confirm("Удалить привязку этой сети?")) void run({ action: "ips.remove", id: b.id });
                  }}
                >
                  Удалить
                </button>
              </div>
            ))}
            <form
              className="grid gap-2"
              onSubmit={(e) => {
                e.preventDefault();
                void run({ action: "ips.add", kind, value: value(new FormData(e.currentTarget), "value") }, e.currentTarget);
              }}
            >
              <select
                className={input}
                aria-label="Способ привязки"
                value={kind}
                onChange={(e) => setKind(e.target.value as typeof kind)}
              >
                <option value="static">Постоянный IPv4</option>
                <option value="ddns_host">DDNS-имя</option>
                <option value="ddns_push">DynDNS2 с роутера</option>
              </select>
              {kind !== "ddns_push" && (
                <input
                  key={kind}
                  className={input}
                  name="value"
                  required
                  aria-label="Адрес сети"
                  placeholder={kind === "static" ? "Внешний IPv4" : "home.example.org"}
                />
              )}
              <button className={button}>Добавить сеть</button>
            </form>
            {push && (
              <>
                <small>Сохраните ключ сейчас. Он показывается один раз.</small>
                <CopyField label="Путь обновления" value={s.ddnsUrl} />
                <CopyField label="Логин" value={push.login} />
                <CopyField label="Пароль" value={push.key} />
              </>
            )}
          </section>
          <section className={panel}>
            <h2 className="m-0 text-xl">
              Собственные сервисы · {s.services.length}/{limits.max_custom_services}
            </h2>
            {s.services.map((c) => (
              <div className="grid gap-2 border-t border-line pt-3" key={c.id}>
                <strong>{c.name}</strong>
                {c.domains.map((d) => (
                  <div className="break-all text-sm" key={d.domain}>
                    {d.domain} · {d.status === "restricted" ? "Ограничен правилами сервиса" : !c.enabled ? "Отключён" : sync}
                  </div>
                ))}
                <div className={row}>
                  <button className={button} onClick={() => setEditing(c.id)}>
                    Изменить
                  </button>
                  <button className={button} onClick={() => run({ action: "services.toggle", id: c.id, enabled: !c.enabled })}>
                    {c.enabled ? "Отключить" : "Включить"}
                  </button>
                  <button
                    className="text-sm text-err"
                    onClick={() => {
                      if (confirm("Удалить сервис «" + c.name + "»?")) void run({ action: "services.delete", id: c.id });
                    }}
                  >
                    Удалить
                  </button>
                </div>
              </div>
            ))}
            <form
              key={editing ?? "new"}
              className="grid gap-2"
              onSubmit={(e) => {
                e.preventDefault();
                const f = new FormData(e.currentTarget);
                void run(
                  { action: "services.save", id: edit?.id, name: value(f, "name"), domains: value(f, "domains").split(/\s+/) },
                  e.currentTarget,
                );
              }}
            >
              <input
                name="name"
                className={input}
                maxLength={60}
                required
                placeholder="Название сервиса"
                aria-label="Название сервиса"
                defaultValue={edit?.name}
              />
              <textarea
                name="domains"
                className={input}
                rows={4}
                required
                placeholder="Один домен на строку"
                aria-label="Домены"
                defaultValue={edit?.domains.map((d) => d.domain).join("\n")}
              />
              <small>
                Доменов {s.services.reduce((n, c) => n + c.domains.length, 0)}/{limits.max_custom_domains}. Поддомены учитываются
                автоматически.
              </small>
              <button className={button}>{edit ? "Сохранить" : "Добавить сервис"}</button>
              {edit && (
                <button type="button" onClick={() => setEditing(undefined)}>
                  Отмена
                </button>
              )}
            </form>
          </section>
          <section className={panel}>
            <h2 className="m-0 text-xl">Каталог Перевала</h2>
            {s.categories.map((c) => (
              <label className={row} key={c.id}>
                <input
                  type="checkbox"
                  checked={c.enabled}
                  onChange={(e) => run({ action: "categories.toggle", id: c.id, enabled: e.target.checked })}
                />
                {c.name}
              </label>
            ))}
            <h2 className="m-0 mt-4 text-xl">
              Исключения · {s.exclusions.length}/{limits.max_exclusions}
            </h2>
            <small>Эти домены и их поддомены будут открываться напрямую.</small>
            {s.exclusions.map((domain) => (
              <div key={domain} className={row}>
                <span className="flex-1 break-all">{domain}</span>
                <button className={button} onClick={() => run({ action: "exclusions.remove", domain })}>
                  Удалить
                </button>
              </div>
            ))}
            <form
              className={row}
              onSubmit={(e) => {
                e.preventDefault();
                void run({ action: "exclusions.add", domain: value(new FormData(e.currentTarget), "domain") }, e.currentTarget);
              }}
            >
              <input
                name="domain"
                required
                placeholder="example.org"
                aria-label="Домен исключения"
                className={input + " flex-1"}
              />
              <button className={button}>Добавить</button>
            </form>
          </section>
        </fieldset>
      )}
    </div>
  );
}
