import type { Metadata } from "next";
import { claude, posts } from "@/content/blog";
import { SITE } from "@/content/site";
import { pageOpenGraph } from "@/lib/metadata";
import { PostCard } from "@/components/PostCard";
import { JsonLd } from "@/components/JsonLd";
import { DedicatedLink } from "@/components/dedicated/DedicatedLink";

const title = "Блог о сетевых настройках ИИ-агентов";
const description =
  "Как работают Claude Code, Codex, Cursor, Gemini CLI и GitHub Copilot в разных сетях. Когда нужен выделенный IP и как проверить настройки.";
export const metadata: Metadata = {
  title,
  description,
  alternates: { canonical: "/blog" },
  openGraph: pageOpenGraph({ url: "/blog", title, description }),
};

export default function Blog() {
  return (
    <div className="wrap py-14">
      <p className="eyebrow">Блог Перевала</p>
      <h1 className="mt-4 max-w-[24ch] text-4xl font-semibold leading-tight tracking-tight sm:text-5xl">Как ИИ-агенты работают в сети</h1>
      <p className="mt-4 max-w-[62ch] text-lg text-mute">
        Где выполняется код, какой IP видит сервис и что проверить, если в браузере всё работает, а в терминале нет.
      </p>
      <div className="mt-9 grid gap-5 md:grid-cols-2">
        {posts.map((post) => (
          <PostCard post={post} key={post.slug} featured={post === claude} />
        ))}
      </div>
      <DedicatedLink source="blog/index" href="/dedicated#compare" className="btn-secondary mt-8">
        Сравнить тарифы на странице Dedicated
      </DedicatedLink>
      <JsonLd
        data={{
          "@context": "https://schema.org",
          "@type": "Blog",
          name: title,
          url: SITE.origin + "/blog",
          blogPost: posts.map((post) => ({ "@type": "BlogPosting", headline: post.title, url: SITE.origin + "/blog/" + post.slug })),
        }}
      />
    </div>
  );
}
