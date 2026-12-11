import type { Metadata } from "next";
import Link from "next/link";
import { Activity, Cpu, HeartHandshake, Server, ShieldCheck } from "lucide-react";
import { MountainPassBackdrop } from "@/components/MountainPassBackdrop";
import { MouseTrailCanvas } from "@/components/MouseTrailCanvas";
import { Badge, Section } from "@/components/Section";
import { DonateLink } from "@/components/donate/DonateLink";
import { SITE } from "@/content/site";
import { pageOpenGraph } from "@/lib/metadata";

const TITLE = `Поддержать ${SITE.name} — донат на новые серверы Free`;
const DESCRIPTION = `Зачем нужен донат ${SITE.name}: все пожертвования идут на добавление новых серверов в бесплатную Free-инфраструктуру и снижение вечерней нагрузки.`;

export const metadata: Metadata = {
  title: { absolute: TITLE },
  description: DESCRIPTION,
  alternates: { canonical: "/donate" },
  openGraph: pageOpenGraph({ url: "/donate", title: TITLE, description: DESCRIPTION }),
};

export default function DonatePage() {
  const { name, counts, donateUrl } = SITE;

  return (
    <div>
      <section className="hero-pass" aria-labelledby="donate-h">
        <MountainPassBackdrop variant="subtle" />
        <div className="wrap relative z-10 py-14 sm:py-20">
          <div className="flex flex-wrap gap-2">
            <Badge>Поддержка сообщества</Badge>
            <Badge tone="mute">На новые серверы Free-кластера</Badge>
          </div>
          <h1 id="donate-h" className="m-0 mt-5 max-w-[22ch] text-[clamp(32px,5vw,48px)] font-semibold leading-[1.08] tracking-[-0.03em]">
            Помогите добавить новые серверы в бесплатный {name}
          </h1>
          <p className="mt-5 max-w-[66ch] text-[17px] text-mute">
            {name} Free остаётся полностью бесплатным и работает без аккаунта, рекламы и трекинга. Когда вы отправляете донат, администрация сервиса направляет средства на аренду и подключение новых прокси-воркеров в Free-инфраструктуру — чтобы ChatGPT, Claude, Gemini и {counts.free_services} сервисов открывались быстро даже в часы пиковой вечерней нагрузки.
          </p>
          <div className="mt-7 flex flex-col items-start gap-3 sm:flex-row sm:flex-wrap sm:items-center">
            <DonateLink href={donateUrl} source="donate_hero" />
            <Link href="/pro" className="btn-secondary">
              Нужны свободные серверы прямо сейчас? {name} Pro
            </Link>
          </div>
        </div>
      </section>

      <Section
        id="why"
        eyebrow="Зачем нужен донат"
        title="Как ваш донат превращается в новые серверы Free"
        lead="Бесплатный кластер ограничен пропускной способностью и расчётным числом клиентов на каждый узел. Мы не ограничиваем доступ искусственно — мы расширяем парк серверов по мере поступления поддержки."
      >
        <div className="grid gap-4 md:grid-cols-3">
          {[
            {
              icon: Server,
              eyebrow: "Шаг 1 · Новые воркеры",
              title: "Добавление серверов в Free-кластер",
              text: "По мере накопления донатов администрация арендует и вводит в строй дополнительные зарубежные VPS-воркеры в пулы Free-инфраструктуры.",
            },
            {
              icon: Cpu,
              eyebrow: "Шаг 2 · Балансировка",
              title: "Больше ёмкость и меньше задержка",
              text: "Каждый новый сервер увеличивает общую ёмкость кластера: DNS-балансировщик автоматически распределяет пользователей между свободными узлами, убирая вечерние очереди.",
            },
            {
              icon: ShieldCheck,
              eyebrow: "Шаг 3 · Без компромиссов",
              title: "Никакой рекламы и продажи данных",
              text: "Донаты и подписки Pro — единственный источник финансирования инфраструктуры. Мы не встраиваем рекламу и не монетизируем трафик пользователей.",
            },
          ].map((item) => (
            <article key={item.title} className="card relative overflow-hidden hover:border-line-strong">
              <MouseTrailCanvas cellSize={16} maxAlpha={0.16} decay={0.03} />
              <div className="relative z-10">
                <item.icon className="h-6 w-6 text-accent" aria-hidden />
                <p className="eyebrow m-0 mt-3">{item.eyebrow}</p>
                <h3 className="m-0 mt-1 text-[17px] font-semibold">{item.title}</h3>
                <p className="m-0 mt-2 text-[15px] text-mute">{item.text}</p>
              </div>
            </article>
          ))}
        </div>

        <div className="note mt-5 [&_p]:m-0 [&_p+p]:mt-2" role="note">
          <p>
            <strong>Важно знать перед отправкой доната:</strong> донат — это добровольная поддержка бесплатной инфраструктуры для всех пользователей; он не включает подписку Pro и дополнительные категории сервисов.
          </p>
          <p>
            Если вам нужен персональный доступ без вечерней нагрузки и расширенный каталог (Notion, Miro, Coda, Adobe, Spotify, игры) уже сегодня, оформите{" "}
            <Link href="/pro" className="font-medium underline underline-offset-4">
              {name} Pro
            </Link>
            . Текущую загрузку и число активных узлов всегда можно посмотреть на странице{" "}
            <Link href="/stats" className="font-medium underline underline-offset-4">
              статистики кластера
            </Link>
            .
          </p>
        </div>
      </Section>

      <Section id="support" eyebrow="Поддержать" title="Сделать вклад в развитие Free-инфраструктуры">
        <div className="card-featured flex flex-col gap-5 sm:flex-row sm:items-center sm:justify-between">
          <div className="max-w-[56ch]">
            <p className="m-0 flex items-center gap-2 text-[17px] font-semibold text-ink">
              <HeartHandshake className="h-5 w-5 text-accent" aria-hidden />
              Прямой сбор на новые серверы на Lava.top
            </p>
            <p className="m-0 mt-2 text-[15px] text-mute">
              Любая сумма помогает оплачивать хостинг действующих узлов и запускать новые серверы в Free-пулах. Спасибо каждому, кто поддерживает проект.
            </p>
          </div>
          <div className="flex shrink-0 flex-wrap items-center gap-3">
            <DonateLink href={donateUrl} source="donate_bottom" label="Перейти к донату" />
            <Link href="/stats" className="btn-secondary !px-4 !py-3 !text-[15px]">
              <Activity className="h-4 w-4" aria-hidden /> Нагрузка сейчас
            </Link>
          </div>
        </div>
      </Section>
    </div>
  );
}
