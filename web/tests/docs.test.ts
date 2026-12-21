import { describe, expect, it } from "vitest";
import sitemap from "@/app/sitemap";
import { articles } from "@/content/docs";
import { SITE } from "@/content/site";

describe("Документация", () => {
  it("публикует уникальные адреса и метаданные", () => {
    const urls = sitemap().map(e => e.url);
    for (const field of ["slug", "title", "description"] as const) {
      expect(new Set(articles.map(a => a[field])).size).toBe(articles.length);
    }
    for (const path of ["/docs", ...articles.map(a => "/docs/" + a.slug)]) {
      expect(urls.filter(url => url === SITE.origin + path)).toHaveLength(1);
    }
  });

  it("содержит рабочие ссылки на разделы и уникальные якоря", () => {
    const pages = new Set(sitemap().map(e => new URL(e.url).pathname));
    for (const article of articles) {
      const ids = article.chapters.map(c => c.id);
      expect(new Set(ids).size).toBe(ids.length);
      for (const chapter of article.chapters) {
        expect(chapter.steps.length).toBeGreaterThan(0);
        for (const [href] of chapter.links ?? []) {
          if (!href.startsWith("/") || href.startsWith("/account")) continue;
          const [path = "", id] = href.split("#");
          expect(pages.has(path), href).toBe(true);
          if (id) expect(articles.find(a => "/docs/" + a.slug === path)?.chapters.map(c => c.id)).toContain(id);
        }
      }
    }
  });
});
