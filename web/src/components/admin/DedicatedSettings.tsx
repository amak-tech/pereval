import Link from "next/link";
import { and, desc, eq, isNotNull } from "drizzle-orm";
import { db, schema } from "@/lib/db/client";
import { dedicatedAccount } from "@/lib/dedicated-account";
import { family } from "@/lib/dedicated-access";
import { dedicatedStates, domainLabel, syncLabel } from "@/lib/dedicated-labels";
import { Badge } from "@/components/Section";
import { DedicatedProfileAccess } from "./actions";
import { fmtDt, Mono, Stat, Table } from "./ui";

const bindingTypes: Record<string, string> = {
  static: "Постоянный IPv4",
  ddns_host: "DDNS-имя",
  ddns_push: "DynDNS2",
};
const heading = "m-0 mb-2 text-sm font-semibold";

export async function DedicatedSettings({ userId }: { userId: string }) {
  const s = await dedicatedAccount(userId);
  if (!s) return null;
  const { limits, locations } = family;
  const profiles = schema.dedicatedProfiles;
  const servers = schema.dedicatedServers;
  const revoked = await db()
    .select({ id: profiles.id, label: profiles.label, revoked: profiles.revokedAt, lastSeen: profiles.lastSeenAt })
    .from(profiles)
    .innerJoin(servers, eq(servers.id, profiles.serverId))
    .where(and(eq(servers.userId, userId), isNotNull(profiles.revokedAt)))
    .orderBy(desc(profiles.revokedAt));
  const domains = s.services.reduce((count, service) => count + service.domains.length, 0);
  return (
    <div className="mb-5 grid min-w-0 gap-5 border-b border-line pb-5">
      <div className="grid min-w-0 grid-cols-1 gap-2 sm:grid-cols-2 lg:grid-cols-4">
        <Stat
          label={s.location === "external" ? "Внешний VPS" : locations.find((l) => l.id === s.location)?.name || s.location || "Локация не выбрана"}
          value={dedicatedStates[s.status] ?? s.status}
          hint={
            s.status === "provisioning" ? (
              dedicatedStates[s.phase]
            ) : (
              <Link href={"/admin/dedicated#user-" + userId}>Управление сервером</Link>
            )
          }
        />
        <Stat label="Доступ до" value={s.until ? fmtDt(s.until) : "Неактивен"} tone={s.until ? "ok" : "warn"} />
        <Stat label="IPv4 для роутера" value={s.ip ?? "—"} hint={<Mono>{s.domain ?? "—"}</Mono>} />
        <Stat
          label="Последняя связь"
          value={fmtDt(s.lastSeen)}
          hint={s.ip ? syncLabel(s.sync) : undefined}
          tone={s.sync === "failed" ? "err" : undefined}
        />
      </div>
      <section className="min-w-0">
        <h3 className={heading}>
          Профили и токены · {s.profiles.length}/{limits.max_profiles}
        </h3>
        {!s.secureReady && (
          <p className="text-sm text-mute">Адреса доступны при действующей подписке и настроенном защищённом DNS.</p>
        )}
        {!s.profiles.length && <p className="m-0 text-sm text-mute">Нет действующих профилей.</p>}
        <div className="grid gap-2">
          {s.profiles.map((p) => (
            <div className="grid min-w-0 gap-2 rounded-lg border border-line p-3" key={p.id}>
              <div className="flex flex-wrap items-center gap-x-5 gap-y-1 text-xs text-mute">
                <strong className="break-all text-sm text-ink">{p.label}</strong>
                <span>Создан {fmtDt(p.createdAt)}</span>
                <span>{p.lastSeen ? "Активность " + fmtDt(p.lastSeen) : "Активности не было"}</span>
                {p.previousUntil && p.previousUntil > new Date() && (
                  <Badge tone="warn">Прежний токен действует до {fmtDt(p.previousUntil)}</Badge>
                )}
              </div>
              {s.secureReady && <DedicatedProfileAccess userId={userId} profileId={p.id} />}
            </div>
          ))}
        </div>
        {!!revoked.length && (
          <details className="mt-2">
            <summary className="cursor-pointer text-sm text-mute">Отозванные профили · {revoked.length}</summary>
            <Table head={["Профиль", "Последняя активность", "Отозван"]}>
              {revoked.map((p) => (
                <tr key={p.id}>
                  <td>{p.label}</td>
                  <td>{fmtDt(p.lastSeen)}</td>
                  <td>{fmtDt(p.revoked)}</td>
                </tr>
              ))}
            </Table>
          </details>
        )}
      </section>
      <section className="min-w-0">
        <h3 className={heading}>
          IP и DDNS · {s.ips.length}/{limits.max_bound_ips}
        </h3>
        <Table head={["IPv4", "Тип", "Имя хоста или логин", "Добавлен", "Обновлён"]} empty="Нет привязанных сетей.">
          {s.ips.map((b) => (
            <tr key={b.id}>
              <td>
                <Mono>{b.ip ?? "Ожидаем адрес"}</Mono>
              </td>
              <td>{bindingTypes[b.kind] ?? b.kind}</td>
              <td>
                <Mono>{b.kind === "ddns_push" ? "ded-" + b.id : (b.hostname ?? "—")}</Mono>
              </td>
              <td>{fmtDt(b.createdAt)}</td>
              <td>{fmtDt(b.resolvedAt)}</td>
            </tr>
          ))}
        </Table>
        {s.ips.some((b) => b.kind === "ddns_push") && (
          <p className="mb-0 text-xs text-mute">
            Путь обновления <Mono>{s.ddnsUrl}</Mono>. Пароль показывается только при создании привязки.
          </p>
        )}
      </section>
      <section className="min-w-0">
        <h3 className={heading}>
          Собственные сервисы · {s.services.length}/{limits.max_custom_services} · Домены {domains}/{limits.max_custom_domains}
        </h3>
        <Table head={["Сервис", "Состояние", "Домены"]} empty="Пользователь не добавлял свои сервисы.">
          {s.services.map((service) => (
            <tr key={service.id}>
              <td className="break-all">{service.name}</td>
              <td>
                <Badge tone={service.enabled ? "ok" : "mute"}>{service.enabled ? "Включён" : "Отключён"}</Badge>
              </td>
              <td>
                {service.domains.map((d) => (
                  <div key={d.domain} className="flex flex-wrap items-baseline justify-between gap-x-3 py-0.5">
                    <Mono>{d.domain}</Mono>
                    <span className={d.status === "restricted" ? "text-warn" : "text-mute"}>
                      {domainLabel(d.status, service.enabled, s.sync)}
                    </span>
                  </div>
                ))}
              </td>
            </tr>
          ))}
        </Table>
      </section>
      <section>
        <h3 className={heading}>Каталог Перевала</h3>
        <div className="flex flex-wrap gap-2">
          {s.categories.map((c) => (
            <Badge key={c.id} tone={c.enabled ? "ok" : "mute"}>
              {c.name} · {c.enabled ? "вкл." : "выкл."}
            </Badge>
          ))}
        </div>
      </section>
      <section className="min-w-0">
        <h3 className={heading}>
          Исключения · {s.exclusions.length}/{limits.max_exclusions}
        </h3>
        {s.exclusions.length ? (
          <div className="flex flex-wrap gap-x-4 gap-y-1">
            {s.exclusions.map((domain) => (
              <Mono key={domain}>{domain}</Mono>
            ))}
          </div>
        ) : (
          <p className="m-0 text-sm text-mute">Исключений нет.</p>
        )}
      </section>
    </div>
  );
}
