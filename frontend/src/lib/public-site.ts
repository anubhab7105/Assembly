import type { Metadata } from "next"

export const PRODUCTION_ORIGIN = "https://getassembly.vercel.app"
export const ASSEMBLY_REPOSITORY = "https://github.com/anubhab7105/Assembly"
// Next merges openGraph shallowly: a child page's block replaces the root one, so both must set this.
export const SOCIAL_IMAGE = {
  url: "/social-preview.png",
  width: 1200,
  height: 630,
  alt: "Assembly: local-first multi-agent AI workspace",
}

export function publicSiteUrl(pathname: `/${string}`): string {
  return new URL(pathname, PRODUCTION_ORIGIN).href
}

export function publicPageMetadata(
  pathname: `/${string}`,
  title: string,
  description: string,
): Metadata {
  const url = publicSiteUrl(pathname)
  return {
    title,
    description,
    alternates: { canonical: url },
    openGraph: {
      title: `${title} | Assembly`,
      description,
      url,
      siteName: "Assembly",
      type: "website",
      images: [SOCIAL_IMAGE],
    },
  }
}
