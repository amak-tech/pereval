import Link from "next/link";
import { ArrowUpRight } from "lucide-react";
import { type Post, readingMinutes } from "@/content/blog";

export function PostCard({ post, featured = false }: { post: Post; featured?: boolean }) {
  return (
    <Link
      href={`/blog/${post.slug}`}
      className={`${featured ? "card-featured md:col-span-2" : "card"} group flex flex-col no-underline hover:border-accent`}
    >
      <span className="eyebrow flex items-center justify-between gap-2">
        {post.agent} · {readingMinutes(post)} мин <ArrowUpRight aria-hidden className="size-5" />
      </span>
      <span
        className={`mt-4 max-w-[35ch] font-semibold leading-tight tracking-tight text-ink group-hover:text-accent ${featured ? "text-2xl sm:text-3xl" : "text-xl"}`}
      >
        {post.title}
      </span>
      <span className="mt-3 max-w-[70ch] text-[15px] text-mute">{post.description}</span>
    </Link>
  );
}
