import { requireAdminPage } from "@/lib/admin-auth";
import { supportsProxyProbe } from "@/lib/dedicated-access";
import { canDelete, canRetry, familyOverview, type DedicatedJob } from "@/lib/family-admin";
import { ActionButton, DedicatedProgressRefresh, ExternalDedicatedForm, ReplaceDedicatedForm } from "@/components/admin/actions";
const euros = (v: number) => (v / 100).toFixed(2) + " €";
const date = (v: string) => (v ? new Date(v).toLocaleString("ru-RU") : "—");
const checkLabels = {
  ok: "все проверки пройдены",
  failed: "есть повторные сбои",
  unknown: "неполные данные",
};
const phases: Record<string, string> = {
  ordering: "заказ VPS",
  booting: "запуск VPS",
  installing: "установка",
  verifying: "проверка нового узла",
};
const operations: Record<string, string> = {
  needs_attention: "Требуется проверка",
  queued: "В очереди",
  running: "Выполняется",
  retry_wait: "Ожидание следующей проверки",
};
const kinds: Record<string, string> = {
  create: "Создание сервера",
  reboot: "Перезагрузка",
  sync_dns: "Сверка DNS",
  issue_cert: "Перевыпуск TLS",
  release: "Отвязка VPS",
  reinstall: "Переустановка Ubuntu и настройка SSH",
  replace: "Замена сервера",
};

function Operation({ id, job, location }: { id: string; job: DedicatedJob; location?: string }) {
  const action = { action: "dedicated.operation", id, job: job.job, revision: job.revision } as const;
  const title = kinds[job.kind] ?? job.kind;
  const target = job.external ? " · " + job.target_ip : job.target_provider ? " · VPS " + job.target_provider : "";
  const review =
    job.external && job.kind === "replace"
      ? "Установка на внешнем VPS может быть частично выполнена. Перед повторным использованием переустановите ОС."
      : job.kind === "reinstall"
        ? "Сначала проверьте переустановку старого VPS, вход по ключу и отключение входа по паролю. После удаления CP не продолжит настройку."
        : job.dispatched_at
          ? "Сначала проверьте результат запроса. Удаление не отменяет уже отправленный запрос."
          : job.kind === "create"
            ? "Клиенту потребуется заново выбрать страну."
            : "";
  return (
    <div className="my-3 grid gap-2 rounded-lg border border-line p-3 text-sm">
      <p>
        <strong>
          {title}
          {target}
        </strong>
        {(job.kind === "replace" || (job.external && job.kind === "create")) && (
          <>
            {" "}
            · {job.external ? "Внешний VPS" : (location ?? job.target_location)} ·{" "}
            {job.dispatched_at ? "проверка DNS" : (phases[job.phase ?? ""] ?? job.phase)}
          </>
        )}
        {" · "}
        {operations[job.operation] ?? job.operation}
      </p>
      {job.last_error && <p className="text-err">{job.last_error}</p>}
      {canDelete(job) && review && <p>{review}</p>}
      {job.operation === "needs_attention" && !job.external && !canDelete(job) && ["create", "replace"].includes(job.kind) && (
        <p>Заказ мог быть отправлен. Сверьте VPS с NetGrid перед повтором. Удаление недоступно.</p>
      )}
      {job.kind === "release" && job.operation === "needs_attention" && (
        <p>Для завершения отвязки проверьте VPS и DNS. Удаление этой задачи оставит сервер в процессе отвязки.</p>
      )}
      {(canRetry(job) || canDelete(job)) && (
        <div className="flex flex-wrap gap-2">
          {canRetry(job) && (
            <ActionButton confirm={`Повторить задачу «${title}»${target} после сверки?`} action={{ ...action, command: "retry" }}>
              Повторить
            </ActionButton>
          )}
          {canDelete(job) && (
            <ActionButton
              variant="danger"
              action={{ ...action, command: "delete" }}
              confirm={`Удалить задачу «${title}»${target} из очереди? VPS и подписка сохранятся. ${review}`}
            >
              Удалить задачу
            </ActionButton>
          )}
        </div>
      )}
    </div>
  );
}

export default async function Page() {
  await requireAdminPage();
  const { provider: p, servers, revenue, locations, externalEnabled, checksEnabled } = await familyOverview();
  return (
    <>
      {servers.some((d) => (checksEnabled && d.ru_check_at && d.status === "ready") ||
        d.jobs.some((j: DedicatedJob) => j.operation !== "needs_attention")) && <DedicatedProgressRefresh />}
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
                Отвязанные VPS NetGrid · {p.released.join(", ")}. Перед использованием проверьте переустановку ОС и смените имя.
                Аренда продолжается.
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
      {servers.map((d) => {
        const jobs: DedicatedJob[] = d.jobs;
        const busy = (kind: string) => jobs.some((j) => j.kind === kind);
        const manage = d.status === "ready" && (d.provider_id || d.external) && !busy("replace");
        const checkable = d.checkable && d.status === "ready" && d.entitled && d.ip && !busy("replace");
        const report = d.ru_report?.ip === d.ip ? d.ru_report : null;
        return (
          <section className="card scroll-mt-20" key={d.id} id={"user-" + d.user_id}>
            <h3>
              {d.email} · {d.slug}
            </h3>
            <p>
              {d.status} · {d.external ? "Внешний VPS" : d.location} · {d.ip}
              {!d.external && d.provider_id && (
                <>
                  {" "}
                  · VPS {d.provider_id} <code>{d.provider_hostname}</code> до {date(d.paid_until)}{" "}
                </>
              )}
              {d.auto_renew === false && "⚠ Автопродление VPS отключено"}
            </p>
            <p>
              TLS до {date(d.expires_at)} · применён {date(d.applied_at)} · связь {date(d.last_seen_at)}
            </p>
            {jobs.map((job) => (
              <Operation key={job.job} id={d.id} job={job} location={locations.find((l) => l.id === job.target_location)?.name} />
            ))}
            <div className="flex flex-wrap gap-2">
              {checkable && checksEnabled && (d.ru_check_at ? (
                <span role="status" className="self-center text-sm text-mute">Идёт проверка DNS и прокси из РФ…</span>
              ) : (
                <ActionButton action={{ action: "dedicated.check", id: d.id, current: d.instance_id }}>
                  Проверить DNS и прокси из РФ
                </ActionButton>
              ))}
              <ActionButton action={{ action: "dedicated.manage", id: d.id, command: "resync" }}>
                Обновить конфигурацию
              </ActionButton>
              {manage && !busy("sync_dns") && (
                <ActionButton action={{ action: "dedicated.manage", id: d.id, command: "sync_dns" }}>Сверить DNS</ActionButton>
              )}
              {manage && !busy("issue_cert") && (
                <ActionButton
                  confirm="Запросить новый сертификат у центра сертификации?"
                  action={{ action: "dedicated.manage", id: d.id, command: "issue_cert" }}
                >
                  Перевыпустить TLS
                </ActionButton>
              )}
              {manage && !d.external && !busy("reboot") && (
                <ActionButton
                  confirm="Перезагрузить VPS? Связь временно прервётся."
                  action={{ action: "dedicated.manage", id: d.id, command: "reboot" }}
                >
                  Перезагрузить
                </ActionButton>
              )}
            </div>
            {checkable && !checksEnabled && (
              <p className="mt-2 text-sm text-mute">Проверки из РФ отключены. Проверьте автоматизацию Dedicated и адрес администратора.</p>
            )}
            {checkable && checksEnabled && !supportsProxyProbe(d.software_version) && (
              <p className="mt-2 text-sm text-mute">
                Для подтверждения HTTPS через прокси нужна версия dedicated-6 или новее. Проверки DNS и доступности портов работают.
              </p>
            )}
            {report && (
              <details className="mt-3 text-sm" key={d.ru_checked_at}>
                <summary className="cursor-pointer font-medium">
                  Последняя проверка из РФ · {date(d.ru_checked_at)} · {checkLabels[report.status as keyof typeof checkLabels]}
                </summary>
                <pre className="mt-2 max-h-96 overflow-auto whitespace-pre-wrap break-words rounded-lg border border-line p-3 text-xs">
                  {report.report}
                </pre>
              </details>
            )}
            {d.status === "ready" && !d.entitled && (
              <p className="mt-3 text-sm">Замена сервера доступна при действующей подписке.</p>
            )}
            {d.status === "ready" &&
              d.entitled &&
              (jobs.length > 0 ? (
                <p className="mt-3 text-sm">Замена сервера станет доступна после завершения или удаления всех задач.</p>
              ) : d.replaceable ? (
                <ReplaceDedicatedForm
                  key={d.instance_id}
                  id={d.id}
                  current={d.instance_id}
                  ip={d.ip}
                  locations={locations}
                  external={d.external}
                />
              ) : (
                <p className="mt-3 text-sm">Для замены проверьте привязку VPS и наличие других экземпляров.</p>
              ))}
            {externalEnabled &&
              d.entitled &&
              jobs.length === 0 &&
              (d.status === "pending" || (d.status === "ready" && d.replaceable)) && (
                <ExternalDedicatedForm
                  key={"external-" + (d.instance_id ?? "pending")}
                  id={d.id}
                  current={d.status === "ready" ? d.instance_id : null}
                  ip={d.ip ?? ""}
                  external={!!d.external}
                />
              )}
          </section>
        );
      })}
    </>
  );
}
