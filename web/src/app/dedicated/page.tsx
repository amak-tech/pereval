import {FamilyForm} from "@/components/dedicated/FamilyForm";
import {family} from "@/lib/dedicated-access";
import {env} from "@/lib/env";
import {auth} from "@/lib/auth";
import type { Metadata } from "next";
import Link from "next/link";
import { ArrowDown, Building, House, Layers, Lock, Wrench } from "lucide-react";
import { Faq } from "@/components/Faq";
import { MountainPassBackdrop } from "@/components/MountainPassBackdrop";
import { MouseTrailCanvas } from "@/components/MouseTrailCanvas";
import { Badge, Section } from "@/components/Section";
import { LeadForm } from "@/components/dedicated/LeadForm";
import { DEDICATED_FAQ } from "@/content/faq";
import { SITE } from "@/content/site";
import { pageOpenGraph } from "@/lib/metadata";

const TITLE = `${SITE.name} Dedicated — выделенный DNS-прокси для семьи и команд`;
const DESCRIPTION = `Персональный DNS-прокси сервер со своим IP и доменом: на домашний роутер для всей семьи, Smart TV и консолей или для команды с собственным списком доменов.`;

export const metadata: Metadata = {
  title: { absolute: TITLE },
  description: DESCRIPTION,
  alternates: { canonical: "/dedicated" },
  openGraph: pageOpenGraph({ url: "/dedicated", title: TITLE, description: DESCRIPTION }),
};

export default async function DedicatedPage() {
  const email=(await auth())?.user?.email;
  const beta=env().DEDICATED_BETA_EMAILS.toLowerCase().split(",").map(v=>v.trim()).filter(Boolean);
  const sales=family.enabled&&env().DEDICATED_SALES==="1"&&env().DEDICATED_SALES_LIMIT>0&&family.locations.length>0&&(!email||!beta.length||beta.includes(email.toLowerCase()));
  const { name, counts } = SITE;
  return (
    <div>
      <section className="hero-pass" aria-labelledby="ded-h">
        <MountainPassBackdrop variant="subtle" />
        <div className="wrap relative z-10 py-14 sm:py-20">
          <div className="flex flex-wrap gap-2">
            <Badge>Для всей семьи и B2B-команд</Badge>
            <Badge tone="mute">Свой IP · свои домены · веб-кабинет</Badge>
          </div>
          <h1 id="ded-h" className="m-0 mt-5 max-w-[22ch] text-[clamp(32px,5vw,48px)] font-semibold leading-[1.08] tracking-[-0.03em]">
            {name} Dedicated — ваш собственный DNS-прокси сервер для семьи или компании
          </h1>
          <p className="mt-5 max-w-[66ch] text-[17px] text-mute">
            Персональный изолированный узел «{name}» с выделенным IPv4-адресом, собственным поддоменом DNS-over-TLS / DoH и управлением через веб-кабинет. Настройте один раз на домашнем роутере для всей семьи или подключите команду — с полным каталогом сервисов и возможностью добавлять <strong>разрешённые домены</strong>.
          </p>
          <div className="mt-6 flex flex-col items-start gap-3 sm:flex-row sm:items-center">
            <a href="#family" className="btn-primary text-[16px]">
              Тариф «Семья» <ArrowDown className="h-4 w-4" aria-hidden />
            </a>
            <Link href="/pro" className="btn-secondary">
              Нужен доступ только для себя? {name} Pro
            </Link>
          </div>
        </div>
      </section>

      <Section id="family" eyebrow="Dedicated Семья" title="1 190 ₽ или 14 $ в месяц">
        <div className="grid gap-5 md:grid-cols-2"><div>
          <p>Один сервер с выделенным IPv4, до {family.limits.max_profiles} профилей и {family.limits.max_bound_ips} привязок IP или DDNS. До {family.limits.max_custom_domains} доменов в {family.limits.max_custom_services} собственных сервисах.</p>
          <p>Проверяем домены по спискам Роскомнадзора, Мининформа Беларуси и внутренним ограничениям. Статус настройки доступен в кабинете. О готовности сообщим по почте.</p>
          <p>Автопродление можно отключить в кабинете. По окончании подписки удалите DNS-профиль с устройств.</p>
        </div><div className="card">{sales?(email?<FamilyForm locations={family.locations}/>:<Link href="/account/login?product=dedicated" className="btn-primary">Войти для покупки</Link>):<><p>Покупка пока закрыта.</p><a className="btn-secondary" href="#waitlist">Оставить заявку</a></>}</div></div>
      </Section>
      <Section id="scenarios" eyebrow="Сценарии" title="Два главных сценария использования">
        <div className="grid gap-4 md:grid-cols-2">
          <article className="card relative overflow-hidden hover:border-line-strong">
            <MouseTrailCanvas cellSize={16} maxAlpha={0.16} decay={0.03} />
            <div className="relative z-10">
              <House className="h-6 w-6 text-accent" aria-hidden />
              <p className="eyebrow m-0 mt-3">Сценарий 1 · Для дома и всей семьи</p>
              <h3 className="m-0 mt-1 text-[17px] font-semibold">Один адрес DNS на роутере — и всё работает</h3>
              <p className="m-0 mt-2 text-[15px] text-mute">Пропишите выделенный IP вашего сервера в настройках домашнего роутера (Keenetic, MikroTik, ASUS, TP-Link) и выпустите профили для телефонов близких:</p>
              <ul className="m-0 mt-3 grid list-disc gap-2 pl-5 text-[15px]">
                <li>
                  <strong>Все домашние устройства сразу:</strong> ноутбуки, смартфоны, планшеты, Smart TV и игровые приставки (Xbox без ошибки <code>0x80a40401</code>, PlayStation) без установки VPN на каждое устройство.
                </li>
                <li>
                  <strong>Музыка, умный дом, учёба и игры:</strong> Spotify, Supercell (Brawl Stars, Clash Royale), техника Bosch / Siemens (Home Connect) и Dyson, Notion, Coursera, edX и ChatGPT работают у всей семьи.
                </li>
                <li>
                  <strong>Российские сервисы не ломаются:</strong> Кинопоиск, Госуслуги, банковские приложения и умный дом продолжают работать напрямую через вашего провайдера.
                </li>
              </ul>
            </div>
          </article>
          <article className="card relative overflow-hidden hover:border-line-strong">
            <MouseTrailCanvas cellSize={16} maxAlpha={0.16} decay={0.03} />
            <div className="relative z-10">
              <Building className="h-6 w-6 text-accent" aria-hidden />
              <p className="eyebrow m-0 mt-3">Сценарий 2 · Для команд и бизнеса (B2B)</p>
              <h3 className="m-0 mt-1 text-[17px] font-semibold">Корпоративный DNS-прокси для работы и дизайна</h3>
              <p className="m-0 mt-2 text-[15px] text-mute">Изолированный сервер для компании или продуктовой команды с фиксированным внешним IP-адресом и централизованным управлением:</p>
              <ul className="m-0 mt-3 grid list-disc gap-2 pl-5 text-[15px]">
                <li>
                  <strong>Доступ к рабочему стеку:</strong> командные пространства Notion, Miro, Coda, Lucidchart, Whimsical, Adobe, Autodesk, SketchUp, Semrush, ChatGPT Team, Claude, Cursor и JetBrains.
                </li>
                <li>
                  <strong>Собственные домены под задачи команды:</strong> добавление разрешённых зарубежных сайтов, документации и SaaS-сервисов через личный кабинет.
                </li>
                <li>
                  <strong>Чистый выделенный IP:</strong> на вашем сервере нет посторонних пользователей. Правила доступа определяют сами платформы.
                </li>
              </ul>
            </div>
          </article>
        </div>
      </Section>

      <Section id="features" eyebrow="Возможности" title={`Что даёт выделенный сервер ${name} Dedicated`}>
        <div className="grid gap-4 md:grid-cols-3">
          {[
            { icon: Layers, eyebrow: "Кастомные списки доменов", title: "Добавляйте свои сайты в веб-кабинете", text: "Нужен редкий зарубежный сайт, стриминг или рабочий сервис, который не открывается из РФ и РБ? Добавьте домен в личном кабинете — настройка сервера обновится автоматически после проверки по реестрам ограничений." },
            { icon: Lock, eyebrow: "Приватный доступ (ACL)", title: "Только ваши устройства и сети", text: "Сервер отвечает только вашим авторизованным IP/подсетям (дом, офис, корпоративный VPN) и именным профилям DoH / DoT (.mobileconfig). Никто посторонний не сможет использовать ваш канал." },
            { icon: Wrench, eyebrow: "Zero-Maintenance", title: "Обслуживание и обновления на нас", text: `Мы сами мониторим доступность узла 24/7, продлеваем TLS-сертификаты, поддерживаем базовый список из ${counts.free_services + counts.pro_services} сервисов и обновляем системное ПО без разрыва активных сессий.` },
          ].map((f) => (
            <div key={f.title} className="card relative overflow-hidden hover:border-line-strong">
              <MouseTrailCanvas cellSize={16} maxAlpha={0.16} decay={0.03} />
              <div className="relative z-10">
                <f.icon className="h-6 w-6 text-accent" aria-hidden />
                <p className="eyebrow m-0 mt-3">{f.eyebrow}</p>
                <h3 className="m-0 mt-1 text-[17px] font-semibold">{f.title}</h3>
                <p className="m-0 mt-2 text-[15px] text-mute">{f.text}</p>
              </div>
            </div>
          ))}
        </div>
        <div className="note mt-5 [&_p]:m-0" role="note">
          <p>
            <strong>Полная приватность на уровне архитектуры.</strong> Даже на выделенном управляемом сервере используется прозрачный TLS SNI-маршрутизатор без расшифровки трафика (без установки корневых CA-сертификатов). Все соединения вашей семьи или сотрудников с OpenAI, Anthropic, Spotify, Notion, Miro или банками остаются зашифрованными от устройства до конечного сервиса.
          </p>
        </div>
      </Section>

      <Section id="waitlist" eyebrow="Заявка" title={`Оставьте заявку на ${name} Dedicated`} lead="Расскажите, для какой задачи нужен выделенный сервер (семья и роутер или команда) и какие сервисы важны в первую очередь. Для команд доступ пока только по заявке.">
        <LeadForm name={name} />
      </Section>

      <Faq items={DEDICATED_FAQ} title={`Частые вопросы о ${name} Dedicated`} />
    </div>
  );
}
