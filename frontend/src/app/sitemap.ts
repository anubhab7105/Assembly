import type { MetadataRoute } from "next"
import { publicSiteUrl } from "@/lib/public-site"

export const dynamic = "force-static"

export default function sitemap(): MetadataRoute.Sitemap {
  const now = new Date()
  return [
    { url: publicSiteUrl("/"), lastModified: now, changeFrequency: "weekly", priority: 1 },
    { url: publicSiteUrl("/get-started"), lastModified: now, changeFrequency: "monthly", priority: 0.8 },
    { url: publicSiteUrl("/science"), lastModified: now, changeFrequency: "monthly", priority: 0.7 },
    { url: publicSiteUrl("/contributors"), lastModified: now, changeFrequency: "weekly", priority: 0.7 },
    { url: publicSiteUrl("/recognition"), lastModified: now, changeFrequency: "monthly", priority: 0.6 },
    { url: publicSiteUrl("/privacy"), lastModified: now, changeFrequency: "monthly", priority: 0.4 },
    { url: publicSiteUrl("/terms"), lastModified: now, changeFrequency: "monthly", priority: 0.4 },
    { url: publicSiteUrl("/cookies"), lastModified: now, changeFrequency: "monthly", priority: 0.4 },
  ]
}
