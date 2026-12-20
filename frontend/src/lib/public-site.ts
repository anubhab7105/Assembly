import type { Metadata } from "next"

export const PRODUCTION_ORIGIN = "https://getassembly.vercel.app"
export const ASSEMBLY_REPOSITORY = "https://github.com/anubhab7105/Assembly"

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
    },
  }
}
