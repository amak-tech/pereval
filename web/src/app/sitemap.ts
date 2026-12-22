import { articles } from "@/content/docs";
import { posts } from "@/content/blog";
import type { MetadataRoute } from "next";
import { allDeviceGuides } from "@/content/pseo-devices";
import { allServicePages } from "@/content/pseo-services";
import { SITE } from "@/content/site";

export default function sitemap(): MetadataRoute.Sitemap {
  const now = new Date();
  const page = (path: string, lastModified: Date, changeFrequency: MetadataRoute.Sitemap[number]["changeFrequency"], priority: number) => ({
    url: `${SITE.origin}${path}`,
    lastModified,
    changeFrequency,
    priority,
  });

  const serviceEntries = allServicePages().map((s) => page(`/services/${s.slug}`, now, "weekly", s.priority));
  const deviceEntries = allDeviceGuides().map((g) => page(`/setup/${g.slug}`, now, "monthly", g.priority));

  return [
    page("/", now, "weekly", 1),
    page("/pro", now, "weekly", 0.9),
    page("/dedicated", now, "monthly", 0.7),
    page("/donate", now, "monthly", 0.6),
    page("/services", now, "weekly", 0.8),
    page("/docs", now, "weekly", 0.9),
    ...articles.map(a => page("/docs/" + a.slug, now, "monthly", 0.8)),
    page("/setup", now, "monthly", 0.8),
    page("/check", now, "weekly", 0.8),
    page("/blog", new Date(Math.max(...posts.map(p => Date.parse(p.updated)))), "weekly", 0.8),
    ...posts.map(p => page("/blog/" + p.slug, new Date(p.updated), "monthly", 0.7)),
    ...deviceEntries,
    ...serviceEntries,
    page("/stats", now, "hourly", 0.4),
    page("/terms", new Date(SITE.termsUpdated), "yearly", 0.3),
    page("/privacy", new Date(SITE.privacyUpdated), "yearly", 0.3),
  ];
}
