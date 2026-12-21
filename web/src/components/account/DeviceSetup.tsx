"use client";

import { useId, useState } from "react";
import Link from "next/link";
import { Apple, Monitor, Router, Smartphone } from "lucide-react";
import { CopyField } from "@/components/CopyButton";

type Dns = { dohUrl?: string | null; dotHost?: string | null; dnsIp?: string | null };
const preference = "pereval.pro.dns";

export function DeviceSetup({ dns: primary, backup, appleUrl, profile }: {
  dns: Dns;
  backup?: Dns | null;
  appleUrl: string;
  profile?: string;
}) {
  const heading = useId();
  // Кабинет загружает настройки после входа. На устройстве сохраняем только выбор маршрута.
  const [useBackup, setBackup] = useState(() => {
    try { return !!backup && localStorage.getItem(preference) === "backup"; }
    catch { return false; }
  });
  const dns = useBackup && backup ? backup : primary;
  function selectBackup(selected: boolean) {
    setBackup(selected);
    try { localStorage.setItem(preference, selected ? "backup" : "primary"); }
    catch { /* При запрете хранения выбор действует до перезагрузки. */ }
  }
  const [tab, setTab] = useState<"apple" | "android" | "desktop" | "router">("apple");
  const tabs = [
    { id: "apple" as const, label: "iPhone / iPad / Mac", icon: Apple },
    { id: "android" as const, label: "Android", icon: Smartphone },
    { id: "desktop" as const, label: "Windows / браузеры", icon: Monitor },
    { id: "router" as const, label: "Роутер / ПК", icon: Router },
  ];
  return (
    <section className={profile ? "min-w-0 rounded-xl border border-line p-3" : "card"} aria-labelledby={heading}>
      <h3 id={heading} className="m-0 text-lg font-semibold">
        Настройка устройств{profile && <span className="break-words"> · {profile}</span>}
      </h3>
      <p className="mt-1 text-sm text-mute">Персональные адреса — ваш ключ доступа. Не публикуйте их.</p>
      {backup && (
        <fieldset className="mt-4 min-w-0">
          <legend className="text-sm font-semibold">DNS для этого устройства</legend>
          <div className="mt-2 grid gap-2 sm:grid-cols-2">
            {[false, true].map((reserve) => (
              <label key={String(reserve)} className={`flex cursor-pointer items-start gap-3 rounded-xl border p-3 text-sm ${useBackup === reserve ? "border-accent bg-accent-soft" : "border-line"}`}>
                <input type="radio" name={heading} className="mt-1 accent-accent" checked={useBackup === reserve} onChange={() => selectBackup(reserve)} />
                <span>
                  <strong className="block">{reserve ? "Резервный · Россия" : "Основной"}</strong>
                  <span className="text-mute">{reserve ? "Через российское зеркало в выбранный регион" : "Напрямую к зарубежному узлу"}</span>
                </span>
              </label>
            ))}
          </div>
          <p className="mt-2 text-sm text-mute">Выбор меняет адреса и профиль ниже. Чтобы переключиться, обновите DNS на устройстве или установите новый профиль Apple.</p>
        </fieldset>
      )}
      {profile && <p className="mt-2 text-sm text-mute">
        {tab === "router" ? "При настройке по IP используется привязка сети. Для отдельного профиля на роутере с поддержкой DoH используйте URL ниже." :
          "Если на устройстве уже настроен Pro, замените его адрес или профиль на Dedicated."}
      </p>}
      <div className="mt-4 flex flex-wrap gap-2" role="group" aria-label="Тип устройства">
        {tabs.map((t) => (
          <button
            key={t.id}
            aria-pressed={tab === t.id}
            type="button"
            onClick={() => setTab(t.id)}
            className={`inline-flex items-center gap-1.5 rounded-full border px-3 py-1.5 text-sm ${tab === t.id ? "border-accent bg-accent-soft text-accent font-semibold" : "border-line text-mute"}`}
          >
            <t.icon className="h-4 w-4" aria-hidden /> {t.label}
          </button>
        ))}
      </div>
      <div className="mt-4 grid gap-3">
        {tab === "apple" ? (
          <>
            <ol className="prose-pereval m-0 grid gap-1.5 text-sm text-mute">
              <li>Откройте эту страницу в Safari на нужном устройстве. Скачайте профиль и разрешите загрузку.</li>
              <li>На iPhone или iPad откройте «Настройки» → «Профиль загружен» → «Установить». Если пункта нет, откройте «Основные» → «VPN и управление устройством».</li>
              <li>На Mac откройте скачанный файл. В системных настройках найдите «Управление устройством» или «Профили», выберите профиль и нажмите «Установить».</li>
            </ol>
            <a href={useBackup && backup ? appleUrl + "?route=backup" : appleUrl} className="btn-primary w-fit">
              Скачать профиль для Apple
            </a>
            {dns.dohUrl ? <CopyField label="DoH URL (если настраиваете вручную)" value={dns.dohUrl} /> : null}
          </>
        ) : null}
        {tab === "android" ? (
          <>
            <ol className="prose-pereval m-0 grid gap-1.5 text-sm text-mute">
              <li>Настройки → Сеть и интернет → Частный DNS (Private DNS).</li>
              <li>Выберите «Имя хоста поставщика частного DNS» и вставьте адрес ниже.</li>
              <li>Вставляйте только имя хоста без https:// и номера порта. Нажмите «Сохранить».</li>
            </ol>
            {dns.dotHost ? <CopyField label="Имя хоста частного DNS (DoT)" value={dns.dotHost} /> : null}
            {dns.dohUrl && (
              <details className="text-sm">
                <summary className="cursor-pointer font-medium">Альтернатива — DoH через Intra</summary>
                <p className="my-3 text-mute">
                  Если частный DNS недоступен, вставьте этот адрес в настройки Intra.
                  Приложение занимает VPN-подключение Android. <Link href="/docs/android-doh">Пошаговая инструкция</Link>
                </p>
                <CopyField label="DoH URL для Intra" value={dns.dohUrl} />
              </details>
            )}
          </>
        ) : null}
        {tab === "desktop" ? (
          <>
            <ol className="prose-pereval m-0 grid gap-1.5 text-sm text-mute">
              <li>Windows 10. Скопируйте DoH URL ниже и <Link href="/docs/windows-10-doh">настройте YogaDNS или браузер</Link>.</li>
              <li>Windows 11. Откройте «Параметры» → «Сеть и Интернет» → свойства подключения → «Назначение DNS-сервера» → «Изменить». Выберите «Вручную», включите IPv4 и укажите IP ниже. Для DNS через HTTPS выберите ручной шаблон и вставьте DoH URL.</li>
              <li>Для отдельного браузера найдите в настройках «Безопасный DNS» или «DNS через HTTPS». Выберите своего провайдера и вставьте полный DoH URL.</li>
            </ol>
            {dns.dohUrl ? <CopyField label="DoH URL" value={dns.dohUrl} /> : null}
            <CopyField label="IP DNS-сервера" value={dns.dnsIp || "—"} />
          </>
        ) : null}
        {tab === "router" ? (
          <>
            <ol className="prose-pereval m-0 grid gap-1.5 text-sm text-mute">
              <li>В разделе IP и DDNS привяжите внешний IPv4 вашей домашней сети. Если он меняется, настройте DDNS.</li>
              <li>Откройте настройки DNS роутера и укажите адрес сервера ниже как единственный DNS. Сохраните изменения.</li>
              <li>Переподключите устройства к Wi-Fi. Если на устройстве включён собственный частный DNS, он может заменить DNS роутера.</li>
            </ol>
            <CopyField label="IP DNS-сервера" value={dns.dnsIp || "—"} />
            {profile && dns.dohUrl && <CopyField label="DoH URL для роутера" value={dns.dohUrl} />}
          </>
        ) : null}
      </div>
    </section>
  );
}
