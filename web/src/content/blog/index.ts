import claude from "./claude";
import codex from "./codex";
import cursor from "./cursor";
import gemini from "./gemini";
import copilot from "./copilot";

export type Post = {
  slug: string;
  service: string;
  agent: string;
  title: string;
  description: string;
  published: string;
  updated: string;
  sources: [[label: string, href: string], ...[label: string, href: string][]];
  sections: [heading: string, body: string][];
};

export { claude };
export const posts: Post[] = [claude, codex, cursor, gemini, copilot];
export const postBySlug = (slug: string) => posts.find((post) => post.slug === slug);

export function readingMinutes(post: Post) {
  return Math.ceil(post.sections.flat().join(" ").trim().split(/\s+/).length / 180);
}
