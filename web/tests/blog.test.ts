import { describe, expect, it } from "vitest";
import { posts, postBySlug, readingMinutes } from "@/content/blog";
import { SITE } from "@/content/site";
import { servicePageBySlug } from "@/content/pseo-services";
import sitemap from "@/app/sitemap";

describe("Блог", () => {
  const urls = sitemap().map((item) => item.url);
  it("публикует индекс и уникальные статьи", () => {
    expect(posts.length).toBeGreaterThan(0);
    expect(urls).toContain(SITE.origin + "/blog");
    for (const field of ["slug", "title", "description", "service"] as const)
      expect(new Set(posts.map((post) => post[field])).size).toBe(posts.length);
    expect(postBySlug("unknown-post")).toBeUndefined();
  });
  it.each(posts)("$slug связан с каталогом, источниками и картой сайта", (post) => {
    expect(post.slug).toMatch(/^[a-z0-9]+(-[a-z0-9]+)*$/);
    expect(postBySlug(post.slug)).toBe(post);
    expect(servicePageBySlug(post.service)).toBeDefined();
    expect(urls.filter((url) => url === SITE.origin + "/blog/" + post.slug)).toHaveLength(1);
    expect(Date.parse(post.updated)).toBeGreaterThanOrEqual(Date.parse(post.published));
    expect(readingMinutes(post)).toBeGreaterThan(0);
    expect(post.sources.length).toBeGreaterThan(0);
    for (const [label, href] of post.sources) {
      expect(label.trim()).toBeTruthy();
      expect(new URL(href).protocol).toBe("https:");
    }
    expect(post.sections.length).toBeGreaterThan(0);
    expect(new Set(post.sections.map(([heading]) => heading)).size).toBe(post.sections.length);
    for (const [heading, body] of post.sections) {
      expect(heading.trim()).toBeTruthy();
      expect(body.trim()).toBeTruthy();
    }
  });
});
