import { requireAdminPage } from "@/lib/admin-auth";
import { familyOverview } from "@/lib/family-admin";
import { ActionButton } from "@/components/admin/actions";
const euros = (v: number) => (v / 100).toFixed(2) + " €";
const date = (v: string) => (v ? new Date(v).toLocaleString("ru-RU") : "—");
export default async function Page() {
  await requireAdminPage();
  const { provider: p, servers, revenue } = await familyOverview();
  return (
    <>
      <h2>Dedicated · Семья</h2>
      <section className="card">
        <h3>NetGrid</h3>
        {p ? (
          <>
            <p>
              Баланс {euros(p.balance)} · {p.level} · сверка {date(new Date(p.at).toISOString())}
            </p>
            <p>Резерв на 7 / 14 / 30 дней по всем VPS · {[p.due7, p.due14, p.due30].map(euros).join(" / ")}</p>
            <p>
              Расходы в месяц {euros(p.cost)}, из них Dedicated {euros(p.dedicatedCost)}
            </p>
            {!!p.released?.length && (
              <p>
                Свободные VPS NetGrid · {p.released.join(", ")}. Перед использованием переустановите ОС и смените имя. Аренда
                продолжается.
              </p>
            )}
            {!!p.orphans.length && <p role="alert">Проверьте непривязанные VPS {p.orphans.join(", ")}</p>}
          </>
        ) : (
          <p>Сверки ещё не было.</p>
        )}
        {revenue.map((r) => (
          <p key={r.currency}>
            Подписки в месяц · {r.gross} {r.currency}, после комиссии 8% остаётся {r.net} {r.currency}
          </p>
        ))}
      </section>
      {servers.map((d) => (
        <section className="card" key={d.id}>
          <h3>
            {d.email} · {d.slug}
          </h3>
          <p>
            {d.status} · {d.location} · {d.ip} · VPS {d.provider_id} <code>{d.provider_hostname}</code> до {date(d.paid_until)}{" "}
            {d.auto_renew === false && "⚠ Автопродление VPS отключено"}
          </p>
          <p>
            TLS до {date(d.expires_at)} · применён {date(d.applied_at)} · связь {date(d.last_seen_at)}
          </p>
          <p>
            {d.kind} {d.operation} {d.last_error}
          </p>
          <div className="flex flex-wrap gap-2">
            <ActionButton action={{ action: "dedicated.manage", id: d.id, command: "resync" }}>
              Обновить конфигурацию
            </ActionButton>
            {d.operation === "needs_attention" && (
              <ActionButton
                confirm="Повторить задачу после сверки с NetGrid?"
                action={{ action: "dedicated.manage", id: d.id, command: "retry" }}
              >
                Повторить
              </ActionButton>
            )}
            {d.status === "ready" && (
              <>
                <ActionButton action={{ action: "dedicated.manage", id: d.id, command: "sync_dns" }}>Сверить DNS</ActionButton>
                <ActionButton
                  confirm="Запросить новый сертификат у центра сертификации?"
                  action={{ action: "dedicated.manage", id: d.id, command: "issue_cert" }}
                >
                  Перевыпустить TLS
                </ActionButton>
              </>
            )}
            {d.status === "ready" && (
              <ActionButton
                confirm="Перезагрузить VPS? Связь временно прервётся."
                action={{ action: "dedicated.manage", id: d.id, command: "reboot" }}
              >
                Перезагрузить
              </ActionButton>
            )}
          </div>
        </section>
      ))}
    </>
  );
}
