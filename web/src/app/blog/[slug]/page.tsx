import type { Metadata } from "next";
import Link from "next/link";
import { notFound } from "next/navigation";
import { posts, postBySlug, readingMinutes } from "@/content/blog";
import { SITE, formatRuDate } from "@/content/site";
import { pageOpenGraph, OG_IMAGE } from "@/lib/metadata";
import { JsonLd } from "@/components/JsonLd";
import { PostCard } from "@/components/PostCard";
import { DedicatedLink } from "@/components/dedicated/DedicatedLink";

type Props = { params: Promise<{ slug: string }> };
export const dynamicParams = false;
export function generateStaticParams() {
  return posts.map(({ slug }) => ({ slug }));
}

export async function generateMetadata({ params }: Props): Promise<Metadata> {
  const post = postBySlug((await params).slug);
  if (!post) notFound();
  const { title, description, published, updated, slug } = post;
  const url = "/blog/" + slug;
  return {
    title,
    description,
    alternates: { canonical: url },
    openGraph: pageOpenGraph({ type: "article", url, title, description, publishedTime: published, modifiedTime: updated }),
  };
}

export default async function Article({ params }: Props) {
  const post = postBySlug((await params).slug);
  if (!post) notFound();
  const { title, description, published, updated, slug, sections } = post;
  const url = SITE.origin + "/blog/" + slug;
  return (
    <div className="wrap py-12 [overflow-wrap:anywhere]">
      <article>
        <header className="max-w-[850px]">
          <Link href="/blog">← Блог Перевала</Link>
          <h1 className="mt-6 text-[clamp(30px,5vw,46px)] font-semibold leading-[1.12] tracking-tight">{title}</h1>
          <p className="mt-5 max-w-[64ch] text-lg text-mute">{description}</p>
          <p className="mt-4 text-sm text-mute">
            <time dateTime={published}>{formatRuDate(published)}</time> · {readingMinutes(post)} мин чтения{" "}
            {updated !== published && (
              <>
                {" "}
                · Обновлено <time dateTime={updated}>{formatRuDate(updated)}</time>
              </>
            )}
          </p>
        </header>
        <div className="mt-9 grid items-start gap-6 lg:grid-cols-[minmax(0,1fr)_18rem] lg:gap-14">
          <nav
            aria-label="Содержание статьи"
            className="card lg:sticky lg:top-24 lg:col-start-2 lg:row-start-1 lg:max-h-[calc(100dvh-8rem)] lg:overflow-y-auto"
          >
            <p className="eyebrow">В статье</p>
            <ol className="mt-4 grid list-decimal gap-2 pl-4 text-sm text-mute">
              {sections.map(([heading], i) => (
                <li key={heading}>
                  <a href={"#part-" + (i + 1)}>{heading}</a>
                </li>
              ))}
            </ol>
          </nav>
          <div className="min-w-0 max-w-[72ch] lg:col-start-1 lg:row-start-1">
            {sections.map(([heading, body], i) => (
              <section key={heading} id={"part-" + (i + 1)} className="mb-10 scroll-mt-24">
                <h2 className="text-2xl font-semibold leading-tight tracking-tight">{heading}</h2>
                {body.split("\n\n").map((p, j) => (
                  <p key={j} className="mt-4 text-[17px] leading-[1.75]">
                    {p}
                  </p>
                ))}
              </section>
            ))}
            <h2 className="text-xl font-semibold">Документация</h2>
            <ul className="my-4 grid gap-2">
              {post.sources.map(([label, href]) => (
                <li key={href}>
                  <a href={href}>{label} ↗</a>
                </li>
              ))}
            </ul>
            <div className="card-featured mt-10">
              <h2 className="text-xl font-semibold">Нужен один IP для нескольких устройств?</h2>
              <p className="my-4 text-mute">
                В Перевале Dedicated вы выбираете страну сервера и подключаете устройства через персональные профили.
              </p>
              <div className="flex flex-wrap items-center gap-4">
                <DedicatedLink source={"blog/" + slug}>Посмотреть Dedicated</DedicatedLink>
                <Link href={"/services/" + post.service}>Настройка Smart DNS</Link>
              </div>
            </div>
          </div>
        </div>
      </article>
      <h2 className="mt-16 mb-5 text-2xl font-semibold">Другие ИИ-агенты</h2>
      <div className="grid gap-5 md:grid-cols-2">
        {posts
          .filter((p) => p.slug !== slug)
          .slice(0, 2)
          .map((p) => (
            <PostCard key={p.slug} post={p} />
          ))}
      </div>
      <JsonLd
        data={[
          {
            "@context": "https://schema.org",
            "@type": "Article",
            headline: title,
            description,
            datePublished: published,
            dateModified: updated,
            mainEntityOfPage: url,
            image: new URL(OG_IMAGE.url, SITE.origin).href,
            author: { "@type": "Organization", name: SITE.name, url: SITE.origin },
          },
          {
            "@context": "https://schema.org",
            "@type": "BreadcrumbList",
            itemListElement: [SITE.name, "Блог", title].map((name, i) => ({
              "@type": "ListItem",
              name,
              position: i + 1,
              item: [SITE.origin + "/", SITE.origin + "/blog", url][i],
            })),
          },
        ]}
      />
    </div>
  );
}
