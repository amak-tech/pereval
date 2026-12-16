import type { Metadata } from "next";
import Link from "next/link";
import { ArrowDown, Network, Lock, Settings2 } from "lucide-react";
import { auth } from "@/lib/auth";
import { renewableProIds } from "@/lib/family-billing";
import { family, familySalesOpen } from "@/lib/dedicated-access";
import { FamilyForm } from "@/components/dedicated/FamilyForm";
import { DedicatedLink } from "@/components/dedicated/DedicatedLink";
import { IpRoute } from "@/components/dedicated/IpRoute";
import { Faq } from "@/components/Faq";
import { MountainPassBackdrop } from "@/components/MountainPassBackdrop";
import { Badge, Section } from "@/components/Section";
import { PostCard } from "@/components/PostCard";
import { claude, posts } from "@/content/blog";
import { DEDICATED_FAQ } from "@/content/faq";
import { SITE } from "@/content/site";
import { pageOpenGraph } from "@/lib/metadata";

const title = `${SITE.name} Dedicated — постоянный IP для Claude Code и ИИ-агентов`;
const description =
  "Выделенный DNS-прокси с собственным IPv4 для Claude Code, Codex, Cursor, Gemini CLI и GitHub Copilot. Подключайте рабочие устройства из разных сетей за 1 190 ₽ в месяц.";
export const metadata: Metadata = {
  title: { absolute: title },
  description,
  alternates: { canonical: "/dedicated" },
  openGraph: pageOpenGraph({ url: "/dedicated", title, description }),
};

export default async function DedicatedPage() {
  const session = await auth();
  const email = session?.user?.email;
  const sales = familySalesOpen(email);
  const { limits } = family;
  const others = posts.filter((post) => post !== claude);
  return (
    <>
      <section className="hero-pass" aria-labelledby="ded-h">
        <MountainPassBackdrop variant="subtle" />
        <div className="wrap relative z-10 py-14 sm:py-20">
          <Badge>{SITE.name} Dedicated</Badge>
          <h1 id="ded-h" className="mt-6 max-w-[25ch] text-[clamp(32px,5vw,54px)] font-semibold leading-[1.08] tracking-[-0.04em]">
            Свой постоянный IP для Claude Code и других ИИ-агентов
          </h1>
          <p className="mt-5 max-w-[62ch] text-lg text-mute">
            Работайте дома, в офисе и в поездках через один выделенный сервер. Запросы к поддерживаемым доменам идут с вашего IPv4. Вы
            выбираете, кто пользуется сервером, а мы его обслуживаем.
          </p>
          <div className="mt-5 flex flex-wrap gap-2">
            {posts.map((p) => (
              <Link
                key={p.slug}
                href={"/blog/" + p.slug}
                className="rounded-full border border-line bg-panel px-3 py-1 text-sm text-ink hover:border-accent"
              >
                {p.agent}
              </Link>
            ))}
          </div>
          <p className="mt-7 font-semibold">1 190 ₽ или 14 $ в месяц · до {limits.max_profiles} профилей</p>
          <div className="mt-4 flex flex-wrap gap-3">
            <DedicatedLink source="hero" href="#family">
              {sales ? "Подключить Dedicated" : "Условия подключения"} <ArrowDown className="size-4" aria-hidden />
            </DedicatedLink>
            <a className="btn-secondary" href="#ip">
              Зачем постоянный IP?
            </a>
          </div>
        </div>
      </section>
      <Section
        id="ip"
        eyebrow="Адрес подключения"
        title="Кто ещё выходит с вашего IP?"
        lead="Сервис видит адрес сервера, с которого пришло соединение. Если этот адрес входит в список разрешённых IP компании, важно знать, кто может им пользоваться."
      >
        <div className="grid gap-5 md:grid-cols-2">
          <IpRoute />
          <IpRoute personal />
        </div>
      </Section>
      <Section
        id="claude"
        eyebrow="Claude Code"
        title="Один адрес для чата, терминала и API"
        lead="Утром вы обсуждаете ошибку в Claude.ai. В офисе просите локальный Claude Code исправить тест, а вечером проверяете результат скриптом через Anthropic API."
      >
        <div className="card-featured grid items-center gap-6 md:grid-cols-2">
          <div>
            <h3 className="text-xl font-semibold">Что объединяет эти запросы</h3>
            <p className="mt-3 text-mute">
              Если браузер, терминал и скрипт используют DNS вашего Dedicated, запросы к этим доменам идут с одного IPv4. Для команд с
              ограничением по IP <a href={claude.sources[0][1]}>Anthropic рекомендует</a> согласовать этот маршрут и для расширения Claude в
              Chrome.
            </p>
            <Link className="mt-5 inline-block font-medium" href={"/blog/" + claude.slug}>
              Как проверить маршрут Claude Code →
            </Link>
          </div>
          <ul className="grid gap-3">
            {[
              ["Веб-чат", "claude.ai"],
              ["Claude API", "api.anthropic.com"],
              ["Claude в Chrome", "bridge.claudeusercontent.com"],
            ].map(([label, host]) => (
              <li key={host} className="min-w-0 rounded-xl border border-line bg-panel p-3">
                <span className="block text-sm text-mute">{label}</span>
                <code className="break-all">{host}</code>
              </li>
            ))}
          </ul>
        </div>
        <p className="mt-5 max-w-[75ch] text-mute">
          Облачная сессия Claude Code запускает команды в собственной сети. Профиль на ноутбуке не управляет её исходящими соединениями.
        </p>
        <DedicatedLink source="claude" href="#family" className="btn-secondary mt-5">
          Выбрать сервер для Claude Code ↓
        </DedicatedLink>
      </Section>
      <Section
        id="agents"
        eyebrow="Блог"
        title="Где работают другие ИИ-агенты?"
        lead="В одних приложениях ваш компьютер связывается с поставщиком модели напрямую, в других запрос передаёт сервер редактора. Посмотрите, для какого участка пути пригодится свой IP."
      >
        <div className="grid gap-4 md:grid-cols-2">
          {others.map((post) => (
            <PostCard key={post.slug} post={post} />
          ))}
        </div>
      </Section>
      <Section id="features" eyebrow="Как это работает" title="Меняйте сеть, сохраняя адрес выхода">
        <div className="grid gap-4 md:grid-cols-3">
          {[
            {
              icon: Network,
              title: "Дома и в поездках",
              text: "Привяжите домашний IP или DDNS и настройте роутер. Для поездок установите профиль на ноутбук или телефон. После смены сети новые подключения пойдут через тот же сервер, если профиль активен.",
            },
            {
              icon: Settings2,
              title: "Только нужные домены",
              text: "Smart DNS возвращает адрес прокси для доменов из каталога и ваших разрешённых дополнений. Остальные сайты открываются обычным путём. DNS только в браузере не меняет настройки терминала.",
            },
            {
              icon: Lock,
              title: "Без расшифровки HTTPS",
              text: "Прокси использует имя сайта из TLS-соединения и передаёт зашифрованные данные. Корневой сертификат устанавливать не нужно. Сертификаты сервера и обновления берёт на себя Перевал.",
            },
          ].map(({ icon: Icon, title, text }) => (
            <article className="card" key={title}>
              <Icon className="text-accent" aria-hidden />
              <h3 className="mt-5 text-lg font-semibold">{title}</h3>
              <p className="mt-2 text-mute">{text}</p>
            </article>
          ))}
        </div>
      </Section>
      <Section
        id="compare"
        eyebrow="Сравнение"
        title="Когда стоит выбрать Dedicated"
        lead="Если вам достаточно общего сервера, начните с Free или Pro. Выбирайте Dedicated, когда важно сохранить за собой конкретный IPv4 и управлять доступом к нему."
      >
        <table className="w-full table-fixed text-left text-[13px] sm:text-base">
          <thead>
            <tr>
              {["Тариф", "Сервер", "Как выбирается адрес"].map((h, i) => (
                <th key={h} className={`pb-3 font-medium text-mute ${i === 0 ? "w-[28%]" : i === 1 ? "w-[29%]" : ""}`}>
                  {h}
                </th>
              ))}
            </tr>
          </thead>
          <tbody>
            {[
              ["Free", "Общий", "Зависит от IP клиента и доступных узлов пула."],
              ["Pro", "Общий для подписчиков", "Привязан к пользователю внутри пула. Может измениться при отказе узла."],
              ["Dedicated", "Персональный", "Один IPv4 на все профили, пока работает ваш экземпляр сервера."],
            ].map(([plan, server, route]) => (
              <tr key={plan} className="border-t border-line align-top [&>*]:py-4 [&>*]:pr-2 [overflow-wrap:anywhere]">
                <th scope="row">{plan === "Dedicated" ? plan : <Link href={plan === "Free" ? "/" : "/pro"}>{plan}</Link>}</th>
                <td>{server}</td>
                <td>{route}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </Section>
      <Section id="family" eyebrow="Перевал Dedicated" title="1 190 ₽ или 14 $ в месяц">
        <div className="grid gap-5 md:grid-cols-2">
          <div className="space-y-4">
            <p>
              Один выделенный IPv4, до {limits.max_profiles} профилей и {limits.max_bound_ips} привязок IP или DDNS. Включены каталог Pro и
              до {limits.max_custom_domains} разрешённых доменов в {limits.max_custom_services} собственных сервисах.
            </p>
            <p>
              Выберите страну при покупке. Когда сервер будет готов, пришлём письмо. Управлять устройствами и отключить автопродление можно
              в кабинете.
            </p>
            <p className="text-sm text-mute">
              Подписки на ИИ и API оплачиваются отдельно. В условиях и платёжных документах тариф может называться Dedicated «Семья». При
              повторном подключении после окончания доступа IP может измениться.
            </p>
          </div>
          <div className="card">
            {!sales ? (
              <p>Подключение временно недоступно.</p>
            ) : email ? (
              <FamilyForm
                locations={family.locations}
                canCancelPro={!!session?.user?.id && (await renewableProIds(session.user.id)).length > 0}
              />
            ) : (
              <Link href="/account/login?product=dedicated" className="btn-primary">
                Войти для покупки
              </Link>
            )}
          </div>
        </div>
      </Section>
      <Section id="scenarios" eyebrow="Другие сценарии" title="Для дома и команды">
        <div className="grid gap-4 md:grid-cols-2">
          <article className="card">
            <h3 className="text-lg font-semibold">Семья и домашние устройства</h3>
            <p className="mt-2 text-mute">
              Настройте DNS на роутере для Smart TV, консолей и домашних компьютеров. Для близких создайте отдельные профили на смартфонах,
              чтобы пользоваться сервером вне дома.
            </p>
          </article>
          <article className="card">
            <h3 className="text-lg font-semibold">Офис и удалённые сотрудники</h3>
            <p className="mt-2 text-mute">
              Добавляйте рабочие домены после проверки ограничений и отзывайте доступ отдельных устройств. Если компания доверяет вашему IP,
              выдавайте профили только согласованным сотрудникам.
            </p>
          </article>
        </div>
      </Section>
      <Faq items={DEDICATED_FAQ} title="Вопросы о Перевал Dedicated" />
    </>
  );
}
