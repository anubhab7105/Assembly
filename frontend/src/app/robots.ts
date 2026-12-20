import type { MetadataRoute } from "next"
import { publicSiteUrl } from "@/lib/public-site"

export const dynamic = "force-static"

export default function robots(): MetadataRoute.Robots {
  return {
    rules: [
      {
        userAgent: "*",
        allow: "/",
        disallow: ["/styleguide/"],
      },
    ],
    sitemap: publicSiteUrl("/sitemap.xml"),
  }
}
