"use client";

import Link from "next/link";
import { useCallback, useEffect, useRef, useState } from "react";
import { AlertTriangle, Apple, Globe, Monitor, Pencil, RefreshCw, Router, Smartphone } from "lucide-react";
import { CopyField } from "@/components/CopyButton";
import { Badge } from "@/components/Section";
import { CHECKOUT_TIMEOUT_MS, PaymentProgress, useResetOnPageRestore, type PaymentPhase } from "@/components/billing/PaymentProgress";
import type { AccountSummary } from "@/lib/account";

type Summary = AccountSummary;

async function api<T>(url: string, init?: RequestInit): Promise<T> {
  const res = await fetch(url, { ...init, headers: { "Content-Type": "application/json", ...(init?.headers ?? {}) }, cache: "no-store" });
  const data = (await res.json().catch(() => ({}))) as T & { ok?: boolean; message?: string };
  if (!res.ok || data.ok === false) throw new Error(data.message || `Ошибка ${res.status}`);
  return data;
}

function fmt(d: string | null): string {
  if (!d) return "—";
  return new Intl.DateTimeFormat("ru-RU", { day: "numeric", month: "long", year: "numeric" }).format(new Date(d));
}

const STATUS_LABEL: Record<string, { text: string; tone: "ok" | "warn" | "mute" | "accent" }> = {
  active: { text: "Активна", tone: "ok" },
  past_due: { text: "Проблема с оплатой", tone: "warn" },
  cancelled: { text: "Отменена", tone: "mute" },
  expired: { text: "Истекла", tone: "mute" },
  pending: { text: "Ожидает оплаты", tone: "mute" },
};

export function AccountDashboard() {
  const [data, setData] = useState<Summary | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [renewPhase, setRenewPhase] = useState<PaymentPhase | null>(null);
  const renewAbort = useRef<AbortController | null>(null);

  useResetOnPageRestore(useCallback(() => setRenewPhase(null), []));

  function cancelRenew() {
    renewAbort.current?.abort("cancelled");
    renewAbort.current = null;
    setRenewPhase(null);
  }

  // Продление / доп. IP / разовое продление: создаём счёт → переходим к оплате. Оверлей с прогрессом вместо «зависшей» кнопки.
  async function renew(currency: "RUB" | "USD", kind: "pro" | "extra_ip" | "topup" | "extra_ip_topup" = "pro", subscriptionId?: string) {
    if (renewPhase) return;
    setNotice(null);
    setRenewPhase("creating");
    const controller = new AbortController();
    renewAbort.current = controller;
    const timeout = setTimeout(() => controller.abort("timeout"), CHECKOUT_TIMEOUT_MS);
    try {
      const r = await api<{ paymentUrl: string }>("/api/account/subscription/renew", {
        method: "POST",
        body: JSON.stringify({ currency, kind, ...(subscriptionId ? { subscriptionId } : {}) }),
        signal: controller.signal,
      });
      setRenewPhase("redirect");
      window.location.assign(r.paymentUrl);
    } catch (e) {
      if (controller.signal.aborted) {
        if (controller.signal.reason === "timeout") setNotice("Платёжный сервис не ответил вовремя. Попробуйте ещё раз.");
      } else {
        setNotice((e as Error).message);
      }
      setRenewPhase(null);
    } finally {
      clearTimeout(timeout);
      if (renewAbort.current === controller) renewAbort.current = null;
    }
  }

  const reload = useCallback(
    () =>
      api<Summary>("/api/account/me")
        .then((d) => {
          setData(d);
          setError(null);
        })
        .catch((e: Error) => setError(e.message)),
    [],
  );

  useEffect(() => {
    const p = reload();
    return () => {
      void p;
    };
  }, [reload]);

  async function run(key: string, fn: () => Promise<void>) {
    setBusy(key);
    setNotice(null);
    try {
      await fn();
      await reload();
    } catch (e) {
      setNotice((e as Error).message);
    } finally {
      setBusy(null);
    }
  }

  if (error) return <div className="mt-6 rounded-xl border border-err bg-err-bg px-4 py-3 text-err">{error}</div>;
  if (!data) return <p className="mt-6 text-mute">Загружаем кабинет…</p>;

  const st = data.subscription;
  const label = STATUS_LABEL[st.status ?? ""] ?? { text: "Нет подписки", tone: "mute" as const };
  const proxyOn = st.mode === "proxy";

  return (
    <div className="mt-6 grid min-w-0 grid-cols-1 gap-6">
      {renewPhase ? <PaymentProgress phase={renewPhase} onCancel={cancelRenew} /> : null}
      {notice ? (
        <div className="rounded-xl border border-warn bg-warn-bg px-4 py-3 text-warn" role="status">
          {notice}
        </div>
      ) : null}

      {/* Подписка */}
      <section className="card" aria-labelledby="sub-h">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <h2 id="sub-h" className="m-0 text-lg font-semibold">
            Подписка
          </h2>
          <Badge tone={label.tone}>{label.text}</Badge>
        </div>
        <dl className="mt-4 grid gap-x-8 gap-y-2 text-sm sm:grid-cols-2">
          <div className="flex justify-between gap-3 border-b border-line py-1.5 sm:border-0">
            <dt className="text-mute">Доступ к сервисам Pro</dt>
            <dd className="m-0 font-semibold">{proxyOn ? `до ${fmt(st.accessUntil)}` : "неактивен"}</dd>
          </div>
          <div className="flex justify-between gap-3 border-b border-line py-1.5 sm:border-0">
            <dt className="text-mute">Следующее списание</dt>
            <dd className="m-0 font-semibold">{st.status === "active" ? fmt(st.periodEnd) : "—"}</dd>
          </div>
          <div className="flex justify-between gap-3 py-1.5">
            <dt className="text-mute">Валюта</dt>
            <dd className="m-0 font-semibold">{st.currency ?? "—"}</dd>
          </div>
          <div className="flex justify-between gap-3 py-1.5">
            <dt className="text-mute">Режим DNS</dt>
            <dd className="m-0 font-semibold">{proxyOn ? "Pro: сервисы проксируются" : st.mode === "plain" ? "Обычный резолвер (без Pro)" : "Отключён"}</dd>
          </div>
        </dl>
        {st.status === "past_due" ? (
          <p className="note mt-4">
            <AlertTriangle className="mr-1 inline h-4 w-4" aria-hidden /> Не удалось списать оплату. Доступ сохраняется до {fmt(st.accessUntil)}. Проверьте карту —
            платёжный сервис повторит попытку, либо оформите подписку заново ниже.
          </p>
        ) : null}
        <div className="mt-5 flex flex-wrap gap-3">
          {st.canCancel ? (
            <button
              type="button"
              className="btn-secondary"
              disabled={busy === "cancel"}
              onClick={() =>
                window.confirm("Отключить автопродление? Доступ сохранится до конца оплаченного периода.") &&
                run("cancel", () => api("/api/account/subscription/cancel", { method: "POST" }))
              }
            >
              Отменить подписку
            </button>
          ) : null}
          {st.canRenew ? (
            <>
              <button type="button" className="btn-primary" disabled={renewPhase !== null} onClick={() => renew("RUB")}>
                Оплатить в рублях
              </button>
              <button type="button" className="btn-secondary" disabled={renewPhase !== null} onClick={() => renew("USD")}>
                Оплатить в долларах
              </button>
            </>
          ) : null}
          {data.canTopup ? (
            <>
              <button type="button" className="btn-secondary" disabled={renewPhase !== null} onClick={() => renew("RUB", "topup")}>
                Продлить на 1 месяц заранее{data.prices.proTopup.RUB ? ` · ${data.prices.proTopup.RUB} ₽` : " (RUB)"}
              </button>
              <button type="button" className="btn-secondary" disabled={renewPhase !== null} onClick={() => renew("USD", "topup")}>
                Продлить заранее (USD){data.prices.proTopup.USD ? ` · $${data.prices.proTopup.USD}` : ""}
              </button>
            </>
          ) : null}
          <Link href="/pro" className="btn-secondary">
            Что входит в Pro
          </Link>
          <Link href="/check" className="btn-secondary">
            Диагностика подключения
          </Link>
        </div>
        {data.canTopup ? (
          <p className="mt-3 text-xs text-mute">
            Разовое продление добавит +1 месяц к текущему сроку ({fmt(st.periodEnd)}) без потери оплаченных дней.
            {st.status === "active" ? " При активном автопродлении дата очередного автосписания не сдвигается, но периоды суммируются." : ""}
          </p>
        ) : null}
        {data.extraIpSubscriptions.length > 0 || data.canBuyExtraIp ? (
          <div className="mt-5 border-t border-line pt-4">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <h3 className="m-0 text-sm font-semibold">Дополнительные слоты IP (+{data.extraIpSlotsPerSub} IP за подписку)</h3>
              {data.canBuyExtraIp ? (
                <div className="flex flex-wrap gap-2">
                  <button type="button" className="btn-secondary !px-3 !py-1.5 !text-xs" disabled={renewPhase !== null} onClick={() => renew("RUB", "extra_ip")}>
                    Докупить +{data.extraIpSlotsPerSub} IP{data.prices.extraIp.RUB ? ` · ${data.prices.extraIp.RUB} ₽/мес` : " (RUB)"}
                  </button>
                  <button type="button" className="btn-secondary !px-3 !py-1.5 !text-xs" disabled={renewPhase !== null} onClick={() => renew("USD", "extra_ip")}>
                    +{data.extraIpSlotsPerSub} IP (USD){data.prices.extraIp.USD ? ` · $${data.prices.extraIp.USD}/мес` : ""}
                  </button>
                </div>
              ) : null}
            </div>
            {data.extraIpSubscriptions.length > 0 ? (
              <>
                <ul className="mt-3 grid gap-2">
                  {data.extraIpSubscriptions.map((ex) => {
                    const exStatus = STATUS_LABEL[ex.status] ?? { text: ex.status, tone: "mute" as const };
                    return (
                      <li key={ex.id} className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-line bg-bg px-3 py-2 text-sm">
                        <div className="flex flex-wrap items-center gap-2">
                          <Badge tone={exStatus.tone}>{exStatus.text}</Badge>
                          <span>+{data.extraIpSlotsPerSub} IP</span>
                          <span className="text-xs text-mute">до {fmt(ex.accessUntil)}</span>
                        </div>
                        <div className="flex flex-wrap items-center gap-2">
                          {ex.canTopup ? (
                            <>
                              <button
                                type="button"
                                className="btn-secondary !px-2.5 !py-1 !text-xs"
                                disabled={renewPhase !== null}
                                onClick={() => renew("RUB", "extra_ip_topup", ex.id)}
                              >
                                Продлить на 1 мес.{data.prices.extraIpTopup.RUB ? ` · ${data.prices.extraIpTopup.RUB} ₽` : " (RUB)"}
                              </button>
                              <button
                                type="button"
                                className="btn-secondary !px-2.5 !py-1 !text-xs"
                                disabled={renewPhase !== null}
                                onClick={() => renew("USD", "extra_ip_topup", ex.id)}
                              >
                                USD{data.prices.extraIpTopup.USD ? ` · $${data.prices.extraIpTopup.USD}` : ""}
                              </button>
                            </>
                          ) : null}
                          {ex.canCancel ? (
                            <button
                              type="button"
                              className="text-xs text-err underline"
                              disabled={busy === `cancel-${ex.id}`}
                              onClick={() =>
                                window.confirm("Отключить автопродление этих дополнительных IP? Слоты сохранятся до конца оплаченного периода.") &&
                                run(`cancel-${ex.id}`, () =>
                                  api("/api/account/subscription/cancel", { method: "POST", body: JSON.stringify({ subscriptionId: ex.id }) }),
                                )
                              }
                            >
                              Отменить
                            </button>
                          ) : null}
                        </div>
                      </li>
                    );
                  })}
                </ul>
                {data.extraIpSubscriptions.some((ex) => ex.canTopup) ? (
                  <p className="mt-2 text-xs text-mute">
                    Разовое продление добавит +1 месяц к текущему сроку выбранной подписки на дополнительные IP без потери оплаченных дней.
                  </p>
                ) : null}
              </>
            ) : (
              <p className="mt-2 text-xs text-mute">Активных дополнительных подписок нет. Можно докупить нужное число слотов в любой момент.</p>
            )}
          </div>
        ) : null}
      </section>

      {/* Настройка устройств */}
      {data.token ? <DevicesCard data={data} /> : (
        <section className="card">
          <h2 className="m-0 text-lg font-semibold">Настройка устройств</h2>
          <p className="mt-2 text-mute">Персональные адреса появятся после первой оплаты.</p>
        </section>
      )}

      {/* IP и DDNS */}
      <BoundIpsCard data={data} busy={busy} run={run} onBuyExtraIp={(currency) => renew(currency, "extra_ip")} renewBusy={renewPhase !== null} />

      {/* Регион проксирования */}
      {data.regions.length > 0 ? <RegionCard data={data} busy={busy} run={run} /> : null}

      {/* Категории */}
      <section className="card" aria-labelledby="cat-h">
        <h2 id="cat-h" className="m-0 text-lg font-semibold">
          Категории сервисов
        </h2>
        <p className="mt-1 text-sm text-mute">Снимите галочку, чтобы категория резолвилась напрямую, минуя прокси. Изменения применяются за секунды.</p>
        <div className="mt-4 grid gap-2 sm:grid-cols-2">
          {data.categories.map((c) => (
            <label key={c.id} className="flex cursor-pointer items-start gap-3 rounded-lg border border-line bg-bg px-3 py-2.5">
              <input
                type="checkbox"
                className="mt-1 h-4 w-4 accent-[var(--accent)]"
                checked={c.enabled}
                disabled={busy === "cat"}
                onChange={(e) => {
                  const disabled = data.categories.filter((x) => (x.id === c.id ? !e.target.checked : !x.enabled)).map((x) => x.id);
                  void run("cat", () => api("/api/account/categories", { method: "PUT", body: JSON.stringify({ disabled }) }));
                }}
              />
              <span className="min-w-0">
                <span className="block text-sm font-semibold">{c.name}</span>
                <span className="block text-xs text-mute">
                  {c.serviceCount} сервисов · {c.tier === "pro" ? "Pro" : "Free"} · пул {c.pool}
                </span>
              </span>
            </label>
          ))}
        </div>
      </section>

      {/* Активность и безопасность */}
      <section className="card" aria-labelledby="act-h">
        <h2 id="act-h" className="m-0 text-lg font-semibold">
          Активность и безопасность
        </h2>
        <dl className="mt-3 grid gap-2 text-sm sm:grid-cols-3">
          <div className="rounded-lg border border-line bg-bg px-3 py-2">
            <dt className="text-xs text-mute">Устройств за 24 ч</dt>
            <dd className="m-0 text-xl font-semibold">{data.activity.devices24h}</dd>
          </div>
          <div className="rounded-lg border border-line bg-bg px-3 py-2">
            <dt className="text-xs text-mute">DNS-запросов за 24 ч</dt>
            <dd className="m-0 text-xl font-semibold">{data.activity.queries24h.toLocaleString("ru-RU")}</dd>
          </div>
          <div className="rounded-lg border border-line bg-bg px-3 py-2">
            <dt className="text-xs text-mute">Последний запрос</dt>
            <dd className="m-0 text-sm font-semibold">{data.activity.lastSeen ? new Date(data.activity.lastSeen).toLocaleString("ru-RU") : "—"}</dd>
          </div>
        </dl>
        <div className="mt-4 flex flex-wrap items-center gap-3">
          <button
            type="button"
            className="btn-secondary"
            disabled={busy === "rotate" || !data.token}
            onClick={() =>
              window.confirm("Сбросить доступ? Все устройства нужно будет перенастроить. Старые настройки продолжат работать ещё 48 часов.") &&
              run("rotate", () => api("/api/account/token/rotate", { method: "POST" }))
            }
          >
            <RefreshCw className="h-4 w-4" aria-hidden /> Сбросить персональный адрес
          </button>
          {data.previousToken ? (
            <span className="text-xs text-mute">Предыдущий адрес работает до {new Date(data.previousToken.validUntil).toLocaleString("ru-RU")}.</span>
          ) : null}
        </div>
      </section>
    </div>
  );
}

function poolShortLabel(pool: string): string {
  switch (pool) {
    case "ai":
      return "ИИ-пул";
    case "media":
      return "Медиа-пул";
    case "default":
      return "Общий пул";
    default:
      return pool;
  }
}

function RegionCard({ data, busy, run }: { data: Summary; busy: string | null; run: (k: string, fn: () => Promise<void>) => Promise<void> }) {
  const saving = busy === "region";
  const select = (region: string | null) => {
    if (saving || data.preferredRegion === region) return;
    void run("region", () => api("/api/account/region", { method: "PUT", body: JSON.stringify({ region }) }));
  };

  return (
    <section className="card" aria-labelledby="reg-h">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h2 id="reg-h" className="m-0 inline-flex items-center gap-2 text-lg font-semibold">
          <Globe className="h-5 w-5 text-accent" aria-hidden /> Регион проксирования
        </h2>
        {saving ? <span className="text-xs text-mute">Сохраняем…</span> : null}
      </div>
      <p className="mt-1 text-sm text-mute">
        Выберите предпочтительный регион серверов. Если в выбранном регионе нет серверов для какого-то пула или они временно недоступны, запросы автоматически пойдут через
        доступный регион. После переключения DNS-кеш устройства может обновляться до 60 секунд.
      </p>
      <div className="mt-4 grid gap-2 sm:grid-cols-3" role="radiogroup" aria-label="Регион проксирования">
        <label
          className={`flex cursor-pointer items-start gap-3 rounded-lg border px-3 py-2.5 transition ${
            data.preferredRegion === null ? "border-accent bg-accent-soft/40" : "border-line bg-bg"
          }`}
        >
          <input
            type="radio"
            name="preferred-region"
            className="mt-1 h-4 w-4 accent-[var(--accent)]"
            checked={data.preferredRegion === null}
            disabled={saving}
            onChange={() => select(null)}
          />
          <span className="min-w-0">
            <span className="block text-sm font-semibold">Авто</span>
            <span className="block text-xs text-mute">Автобалансировка между всеми доступными серверами</span>
          </span>
        </label>
        {data.regions.map((r) => {
          const checked = data.preferredRegion === r.code;
          const poolsText = r.pools.map(poolShortLabel).join(", ");
          return (
            <label
              key={r.code}
              className={`flex cursor-pointer items-start gap-3 rounded-lg border px-3 py-2.5 transition ${
                checked ? "border-accent bg-accent-soft/40" : "border-line bg-bg"
              }`}
            >
              <input
                type="radio"
                name="preferred-region"
                className="mt-1 h-4 w-4 accent-[var(--accent)]"
                checked={checked}
                disabled={saving}
                onChange={() => select(r.code)}
              />
              <span className="min-w-0">
                <span className="flex items-center gap-1.5 text-sm font-semibold">
                  {r.name}
                  <span className="font-mono text-[11px] font-normal uppercase text-mute">{r.code}</span>
                </span>
                <span className="block text-xs text-mute">{poolsText}</span>
                {r.note ? <span className="mt-0.5 block text-xs text-mute">{r.note}</span> : null}
              </span>
            </label>
          );
        })}
      </div>
    </section>
  );
}

function DevicesCard({ data }: { data: Summary }) {
  const [tab, setTab] = useState<"apple" | "android" | "desktop" | "router">("apple");
  const tabs = [
    { id: "apple" as const, label: "iPhone / iPad / Mac", icon: Apple },
    { id: "android" as const, label: "Android", icon: Smartphone },
    { id: "desktop" as const, label: "Windows / браузеры", icon: Monitor },
    { id: "router" as const, label: "Роутер / ПК", icon: Router },
  ];
  return (
    <section className="card" aria-labelledby="dev-h">
      <h2 id="dev-h" className="m-0 text-lg font-semibold">
        Настройка устройств
      </h2>
      <p className="mt-1 text-sm text-mute">Персональные адреса — ваш ключ доступа. Не публикуйте их.</p>
      <div className="mt-4 flex flex-wrap gap-2" role="tablist" aria-label="Тип устройства">
        {tabs.map((t) => (
          <button
            key={t.id}
            role="tab"
            aria-selected={tab === t.id}
            type="button"
            onClick={() => setTab(t.id)}
            className={`inline-flex items-center gap-1.5 rounded-full border px-3 py-1.5 text-sm ${tab === t.id ? "border-accent bg-accent-soft text-accent font-semibold" : "border-line text-mute"}`}
          >
            <t.icon className="h-4 w-4" aria-hidden /> {t.label}
          </button>
        ))}
      </div>
      <div className="mt-4 grid gap-3" role="tabpanel">
        {tab === "apple" ? (
          <>
            <ol className="prose-pereval m-0 grid gap-1.5 text-sm text-mute">
              <li>Скачайте профиль и откройте его. На iPhone: Настройки → Профиль загружен → Установить.</li>
              <li>На Mac: Системные настройки → Конфиденциальность и безопасность → Профили → Установить.</li>
              <li>Готово: DNS-over-HTTPS работает в Wi-Fi и сотовой сети.</li>
            </ol>
            <a href="/api/account/dns.mobileconfig" className="btn-primary w-fit">
              Скачать профиль для Apple
            </a>
            {data.dns.dohUrl ? <CopyField label="DoH URL (если настраиваете вручную)" value={data.dns.dohUrl} /> : null}
          </>
        ) : null}
        {tab === "android" ? (
          <>
            <ol className="prose-pereval m-0 grid gap-1.5 text-sm text-mute">
              <li>Настройки → Сеть и интернет → Частный DNS (Private DNS).</li>
              <li>Выберите «Имя хоста поставщика частного DNS» и вставьте адрес ниже.</li>
              <li>Сохраните. Работает во всех сетях без приложений.</li>
            </ol>
            {data.dns.dotHost ? <CopyField label="Имя хоста частного DNS (DoT)" value={data.dns.dotHost} /> : null}
          </>
        ) : null}
        {tab === "desktop" ? (
          <>
            <ol className="prose-pereval m-0 grid gap-1.5 text-sm text-mute">
              <li>Windows 11: Параметры → Сеть и интернет → Wi-Fi/Ethernet → Назначение DNS-сервера → Вручную → IPv4, укажите IP ниже, шифрование «Только зашифрованные» и шаблон DoH.</li>
              <li>Chrome / Edge / Яндекс / Firefox: в настройках безопасности включите DNS-over-HTTPS с «своим провайдером» и вставьте DoH URL.</li>
            </ol>
            {data.dns.dohUrl ? <CopyField label="DoH URL" value={data.dns.dohUrl} /> : null}
            <CopyField label="IP DNS-сервера" value={data.dns.dnsIp || "—"} />
          </>
        ) : null}
        {tab === "router" ? (
          <>
            <ol className="prose-pereval m-0 grid gap-1.5 text-sm text-mute">
              <li>Привяжите внешний IP вашей сети в блоке «IP-адреса и DDNS» ниже (или настройте DDNS, если IP меняется).</li>
              <li>В роутере или ПК укажите IP DNS-сервера ниже как единственный DNS.</li>
              <li>Все устройства сети получат доступ без настройки каждого.</li>
            </ol>
            <CopyField label="IP DNS-сервера" value={data.dns.dnsIp || "—"} />
          </>
        ) : null}
      </div>
    </section>
  );
}

function BoundIpsCard({
  data,
  busy,
  run,
  onBuyExtraIp,
  renewBusy,
}: {
  data: Summary;
  busy: string | null;
  run: (k: string, fn: () => Promise<void>) => Promise<void>;
  onBuyExtraIp: (currency: "RUB" | "USD") => void;
  renewBusy: boolean;
}) {
  const [host, setHost] = useState("");
  const [staticLabel, setStaticLabel] = useState("");
  const [ddnsLabel, setDdnsLabel] = useState("");
  const [editingId, setEditingId] = useState<string | null>(null);
  const [editingLabel, setEditingLabel] = useState("");
  const [ddnsKey, setDdnsKey] = useState<string | null>(null);
  const [showDdns, setShowDdns] = useState(false);
  const full = data.boundIps.length >= data.maxBoundIps;
  return (
    <section className="card" aria-labelledby="ip-h">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h2 id="ip-h" className="m-0 text-lg font-semibold">
          IP-адреса и DDNS
        </h2>
        <span className="text-xs text-mute">
          Использовано {data.boundIps.length} из {data.maxBoundIps}
        </span>
      </div>
      <p className="mt-1 text-sm text-mute">
        Для роутера, ПК или приставки с обычным DNS. Ваш текущий IP: <b className="font-mono">{data.detectedIp ?? "не определён"}</b>. Можно привязать до {data.maxBoundIps} записей.
      </p>
      {data.boundIps.length ? (
        <ul className="mt-4 grid gap-2">
          {data.boundIps.map((b) => (
            <li
              key={b.id}
              className={`flex flex-wrap items-center justify-between gap-2 rounded-lg border px-3 py-2 text-sm ${
                b.blocked ? "border-warn/60 bg-warn-bg/30" : "border-line bg-bg"
              }`}
            >
              <div className="min-w-0 flex-1">
                {editingId === b.id ? (
                  <form
                    className="flex flex-wrap items-center gap-2"
                    onSubmit={(e) => {
                      e.preventDefault();
                      void run("ip", async () => {
                        await api(`/api/account/ips/${b.id}`, { method: "PATCH", body: JSON.stringify({ label: editingLabel }) });
                        setEditingId(null);
                      });
                    }}
                  >
                    <input
                      value={editingLabel}
                      onChange={(e) => setEditingLabel(e.target.value)}
                      maxLength={60}
                      placeholder="Например, Дом или Офис"
                      className="min-w-0 flex-1 rounded-lg border border-line bg-bg px-2.5 py-1 text-sm"
                      aria-label="Название IP"
                    />
                    <button type="submit" className="btn-primary !px-2.5 !py-1 !text-xs" disabled={busy === "ip"}>
                      Сохранить
                    </button>
                    <button type="button" className="btn-secondary !px-2.5 !py-1 !text-xs" onClick={() => setEditingId(null)}>
                      Отмена
                    </button>
                  </form>
                ) : (
                  <>
                    <div className="flex flex-wrap items-center gap-2">
                      <span className="font-semibold">{b.label || (b.kind === "static" ? "Без названия" : b.hostname || "Роутер")}</span>
                      <span className="font-mono text-xs text-mute">{b.ip ?? "ожидает первого обновления"}</span>
                      {b.blocked ? <Badge tone="warn">Заблокирован (истекла доп. подписка)</Badge> : null}
                    </div>
                    <div className="text-xs text-mute">
                      {b.kind === "static" ? "Статический IP" : b.kind === "ddns_host" ? `DDNS: ${b.hostname}` : "Обновляется роутером (DynDNS2)"}
                      {b.lastError ? <span className="text-warn"> · {b.lastError}</span> : null}
                    </div>
                  </>
                )}
              </div>
              {editingId !== b.id ? (
                <div className="flex items-center gap-3">
                  <button
                    type="button"
                    className="inline-flex items-center gap-1 text-xs text-mute underline hover:text-ink"
                    disabled={busy === "ip"}
                    onClick={() => {
                      setEditingId(b.id);
                      setEditingLabel(b.label);
                    }}
                  >
                    <Pencil className="h-3 w-3" aria-hidden /> Переименовать
                  </button>
                  <button type="button" className="text-xs text-err underline" disabled={busy === "ip"} onClick={() => run("ip", () => api(`/api/account/ips/${b.id}`, { method: "DELETE" }))}>
                    Удалить
                  </button>
                </div>
              ) : null}
            </li>
          ))}
        </ul>
      ) : (
        <p className="mt-3 text-sm text-mute">Привязанных адресов нет.</p>
      )}
      {!full ? (
        <div className="mt-4 grid gap-3 sm:grid-cols-2">
          <form
            className="flex flex-wrap gap-2"
            onSubmit={(e) => {
              e.preventDefault();
              if (!data.detectedIp) return;
              void run("ip", async () => {
                await api("/api/account/ips", { method: "POST", body: JSON.stringify({ kind: "static", label: staticLabel.trim() }) });
                setStaticLabel("");
              });
            }}
          >
            <input
              value={staticLabel}
              onChange={(e) => setStaticLabel(e.target.value)}
              maxLength={60}
              placeholder="Название (необяз., напр. Дом)"
              className="min-w-0 flex-1 rounded-lg border border-line bg-bg px-3 py-2 text-base sm:text-sm"
              aria-label="Название для текущего IP"
            />
            <button type="submit" className="btn-primary" disabled={busy === "ip" || !data.detectedIp}>
              <Globe className="h-4 w-4" aria-hidden /> Привязать мой IP
            </button>
          </form>
          <form
            className="flex flex-wrap gap-2"
            onSubmit={(e) => {
              e.preventDefault();
              if (!host.trim()) return;
              void run("ip", async () => {
                await api("/api/account/ips", { method: "POST", body: JSON.stringify({ kind: "ddns_host", hostname: host.trim(), label: ddnsLabel.trim() }) });
                setHost("");
                setDdnsLabel("");
              });
            }}
          >
            <input
              value={host}
              onChange={(e) => setHost(e.target.value)}
              placeholder="home.duckdns.org"
              className="min-w-0 flex-1 rounded-lg border border-line bg-bg px-3 py-2 text-base sm:text-sm"
              aria-label="DDNS-имя"
            />
            <input
              value={ddnsLabel}
              onChange={(e) => setDdnsLabel(e.target.value)}
              maxLength={60}
              placeholder="Название (необяз.)"
              className="min-w-0 w-36 rounded-lg border border-line bg-bg px-3 py-2 text-base sm:text-sm"
              aria-label="Название для DDNS"
            />
            <button type="submit" className="btn-secondary !px-3" disabled={busy === "ip"}>
              Добавить DDNS
            </button>
          </form>
        </div>
      ) : data.canBuyExtraIp ? (
        <div className="mt-4 flex flex-wrap items-center justify-between gap-3 rounded-lg border border-line bg-bg px-3 py-2.5 text-sm">
          <span>Достигнут лимит в {data.maxBoundIps} IP-адресов.</span>
          <div className="flex flex-wrap gap-2">
            <button type="button" className="btn-primary !px-3 !py-1.5 !text-xs" disabled={renewBusy} onClick={() => onBuyExtraIp("RUB")}>
              Докупить +{data.extraIpSlotsPerSub} IP{data.prices.extraIp.RUB ? ` · ${data.prices.extraIp.RUB} ₽/мес` : ""}
            </button>
            <button type="button" className="btn-secondary !px-3 !py-1.5 !text-xs" disabled={renewBusy} onClick={() => onBuyExtraIp("USD")}>
              +{data.extraIpSlotsPerSub} IP (USD){data.prices.extraIp.USD ? ` · $${data.prices.extraIp.USD}/мес` : ""}
            </button>
          </div>
        </div>
      ) : null}
      <details className="mt-4" open={showDdns} onToggle={(e) => setShowDdns((e.target as HTMLDetailsElement).open)}>
        <summary className="cursor-pointer text-sm font-semibold">Автообновление IP с роутера (DynDNS2)</summary>
        <div className="mt-3 grid gap-3 text-sm text-mute">
          <p className="m-0">
            Keenetic, MikroTik, ASUS, OpenWrt и Synology умеют сообщать свой IP «кастомному DynDNS-провайдеру». Укажите в роутере:
          </p>
          <CopyField label="URL обновления" value={data.ddns.updateUrl} />
          <CopyField label="Логин" value={data.ddns.login} mono={false} />
          {ddnsKey ? (
            <CopyField label="Пароль (ключ — показан один раз)" value={ddnsKey} />
          ) : (
            <div className="flex flex-wrap items-center gap-3">
              <span>Пароль: {data.ddns.hasKey ? "ключ выпущен (скрыт)" : "ключ ещё не выпущен"}</span>
              <button
                type="button"
                className="btn-secondary !px-3 !py-1.5 !text-xs"
                disabled={busy === "ddns"}
                onClick={() =>
                  run("ddns", async () => {
                    const r = await api<{ key: string }>("/api/account/ddns-key/rotate", { method: "POST" });
                    setDdnsKey(r.key);
                    if (!data.boundIps.some((b) => b.kind === "ddns_push")) {
                      await api("/api/account/ips", { method: "POST", body: JSON.stringify({ kind: "ddns_push", label: "Роутер" }) });
                    }
                  })
                }
              >
                {data.ddns.hasKey ? "Перевыпустить ключ" : "Выпустить ключ и включить"}
              </button>
            </div>
          )}
          <p className="m-0 text-xs">
            Формат запроса: <code className="chip">GET {data.ddns.updateUrl}?hostname=router&amp;myip=&lt;ip&gt;</code> с HTTP Basic-авторизацией. Ответы: good, nochg, badauth.
          </p>
        </div>
      </details>
    </section>
  );
}
