import type { Metadata } from "next";
import { Globe, MonitorSmartphone, Router } from "lucide-react";
import Link from "next/link";
import { notFound } from "next/navigation";
import { CopyField } from "@/components/CopyButton";
import { JsonLd } from "@/components/JsonLd";
import { articles } from "@/content/docs";
import { SITE } from "@/content/site";
import { pageOpenGraph } from "@/lib/metadata";

type Props = { params: Promise<{ slug: string }> };
export const dynamicParams = false;
export function generateStaticParams() {
  return articles.map(({ slug }) => ({ slug }));
}

async function getArticle({ params }: Props) {
  const { slug } = await params;
  return articles.find(a => a.slug === slug) ?? notFound();
}

export async function generateMetadata(props: Props): Promise<Metadata> {
  const { title, description, slug } = await getArticle(props);
  const url = "/docs/" + slug;
  return {
    title, description, alternates: { canonical: url },
    openGraph: pageOpenGraph({ type: "article", title: title + " — " + SITE.name, description, url }),
  };
}

function SetupOptions() {
  const options = [
    { icon: Globe, title: "Только сайты", method: "DoH в браузере", href: "/setup/browsers" },
    { icon: MonitorSmartphone, title: "Сайты и приложения", method: "DNS устройства", href: "/setup" },
    { icon: Router, title: "Домашняя сеть", method: "DNS роутера", href: "/docs/network#router" },
  ];
  return (
    <nav aria-label="Где настроить DNS" className="mt-5 grid gap-2 sm:grid-cols-3">
      {options.map(({ icon: Icon, title, method, href }) => (
        <Link key={href} href={href} className="rounded-xl border border-line bg-panel p-4 text-sm no-underline hover:border-accent">
          <Icon className="mb-2 size-5" aria-hidden />
          <span className="block font-semibold text-ink">{title}</span>
          {method} →
        </Link>
      ))}
    </nav>
  );
}

function Addresses() {
  return (
    <aside className="my-6 grid gap-3 rounded-2xl border border-line bg-panel p-5">
      <h3 className="font-semibold">Адреса Free</h3>
      <CopyField label="Обычный DNS · IPv4" value={SITE.free.dns_ip} />
      <CopyField label="Android · имя DoT" value={SITE.free.dot_host} />
      <CopyField label="Браузер и Windows 11 · DoH" value={SITE.free.doh_url} />
      <a href={SITE.appleProfilePath}>Скачать профиль Free для Apple</a>
      <p className="text-sm text-mute">Для платного доступа возьмите адреса в кабинете <Link href="/account">Pro</Link> или <Link href="/account/dedicated">Dedicated</Link>.</p>
    </aside>
  );
}

export default async function Doc(props: Props) {
  const { slug, title, description, group, chapters } = await getArticle(props);
  const url = SITE.origin + "/docs/" + slug;
  return (
    <article className="wrap py-9 sm:py-12">
      <nav className="flex flex-wrap gap-2 text-sm text-mute" aria-label="Хлебные крошки">
        <Link href="/">Главная</Link> / <Link href="/docs">Документация</Link> / {group}
      </nav>
      <h1 className="mt-5 max-w-3xl text-3xl font-semibold tracking-tight sm:text-4xl">{title}</h1>
      <p className="mt-4 max-w-3xl text-lg leading-relaxed text-mute">{description}</p>
      <div className="mt-9 grid items-start gap-8 lg:grid-cols-[16rem_minmax(0,1fr)] lg:gap-14">
        <nav aria-label="В статье" className="grid gap-3 rounded-2xl border border-line bg-panel p-5 text-sm lg:sticky lg:top-24">
          <span className="eyebrow">В статье</span>
          {chapters.map(c => <a key={c.id} href={"#" + c.id} className="text-ink no-underline hover:text-accent">{c.title}</a>)}
          <Link href="/check" className="mt-1 border-t border-line pt-3">Проверить подключение →</Link>
        </nav>
        <div className="min-w-0 max-w-[72ch] [overflow-wrap:anywhere]">
          {chapters.map(c => (
            <section id={c.id} key={c.id} className="mb-9 scroll-mt-24 border-b border-line pb-8">
              <h2 className="mb-5 text-2xl font-semibold tracking-tight">{c.title}</h2>
              <ol className="grid list-decimal gap-4 pl-6 leading-7 marker:font-semibold marker:text-accent">
                {c.steps.map(step => <li key={step} className="pl-2">{step}</li>)}
              </ol>
              {c.copy && <div className="mt-5"><CopyField {...c.copy} /></div>}
              {slug === "start" && c.id === "plan" && <SetupOptions />}
              {((slug === "start" && c.id === "format") || (slug === "smart-tv" && c.id === "before")) && <Addresses />}
              <div className="mt-5 flex flex-wrap gap-x-5 gap-y-2 text-sm">
                {c.links?.map(([href, label]) => <Link key={href} href={href}>{label}</Link>)}
              </div>
            </section>
          ))}
          <nav aria-label="Другие материалы" className="flex flex-wrap gap-4">
            <Link href="/docs">← Вся документация</Link>
            <Link href="/setup">Устройства</Link>
            {slug !== "diagnostics" && <Link href="/docs/diagnostics#support">Связаться с поддержкой</Link>}
          </nav>
        </div>
      </div>
      <JsonLd data={[
        { "@context": "https://schema.org", "@type": "TechArticle", headline: title, description, url,
          inLanguage: "ru", mainEntityOfPage: url, author: { "@type": "Organization", name: SITE.name, url: SITE.origin },
          hasPart: chapters.map(c => ({ "@type": "WebPageElement", name: c.title, url: url + "#" + c.id })),
        },
        { "@context": "https://schema.org", "@type": "BreadcrumbList",
          itemListElement: [ [SITE.name, SITE.origin], ["Документация", SITE.origin + "/docs"], [title, url] ]
            .map(([name, item], i) => ({ "@type": "ListItem", position: i + 1, name, item })),
        },
      ]} />
    </article>
  );
}
