import type { Metadata } from "next"
import { Dancing_Script, Inter, JetBrains_Mono } from "next/font/google"
import { PRODUCTION_ORIGIN, SOCIAL_IMAGE } from "@/lib/public-site"
import "./globals.css"
import "./chat-design.css"
import "./cinematic.css"
import "./minimal.css"

const inter = Inter({
  variable: "--font-sans",
  subsets: ["latin"],
  display: "swap",
})

const jetbrainsMono = JetBrains_Mono({
  variable: "--font-mono",
  subsets: ["latin"],
  display: "swap",
})

const dancingScript = Dancing_Script({
  variable: "--font-dancing-script",
  weight: "500",
  subsets: ["latin"],
  display: "swap",
})

export const metadata: Metadata = {
  metadataBase: new URL(PRODUCTION_ORIGIN),
  title: {
    default: "Assembly: local-first multi-agent AI workspace",
    template: "%s | Assembly",
  },
  description:
    "Assembly is a local-first, bring-your-own-key (BYOK) workspace where AI agents answer independently, challenge each other, and synthesize one result.",
  alternates: {
    canonical: "/",
  },
  robots: {
    index: true,
    follow: true,
  },
  openGraph: {
    title: "Assembly: local-first multi-agent AI workspace",
    description:
      "Run Assembly locally. Compare model responses, challenge assumptions, and review sources and uncertainty where available.",
    url: "/",
    siteName: "Assembly",
    type: "website",
    images: [SOCIAL_IMAGE],
  },
  // Next fills the Twitter title, description and image from each page's openGraph.
  twitter: { card: "summary_large_image" },
  icons: {
    icon: [
      { url: "/favicon.ico", sizes: "any" },
      { url: "/icon.png", type: "image/png", sizes: "32x32" },
    ],
    apple: "/apple-icon.png",
  },
}

import { LayoutWrapper } from "@/components/layout-wrapper"

export default function RootLayout({ children }: { children: React.ReactNode }) {
  return (
    <html
      lang="en"
      data-scroll-behavior="smooth"
      className={`${inter.variable} ${jetbrainsMono.variable} ${dancingScript.variable} h-full antialiased`}
      suppressHydrationWarning
    >
      <head>
        {/* eslint-disable-next-line @next/next/no-sync-scripts -- Applies the saved theme before first paint. */}
        <script
          id="assembly-theme-bootstrap"
          src="/theme-bootstrap.js"
          // Browser extensions can rewrite this tag before hydration; that is not an app mismatch.
          suppressHydrationWarning
        />
      </head>
      <body className="flex min-h-full flex-col bg-background text-foreground">
        <LayoutWrapper>{children}</LayoutWrapper>
      </body>
    </html>
  )
}
