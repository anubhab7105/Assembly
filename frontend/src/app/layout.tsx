import type { Metadata } from "next"
import { Inter, JetBrains_Mono } from "next/font/google"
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

export const metadata: Metadata = {
  metadataBase: new URL("https://assembly-murex.vercel.app"),
  title: {
    default: "Assembly: local-first multi-agent AI workspace",
    template: "%s | Assembly",
  },
  description:
    "Assembly is a local-first multi-agent AI workspace for independent first passes, structured disagreement, optional research, and synthesis with sources and uncertainty where available. BYOK, no Assembly account required.",
  keywords: ["AI agents", "research", "consensus", "multi-agent", "LLM", "BYOK"],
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
  },
  twitter: {
    card: "summary",
    title: "Assembly: one hard question, one cited answer",
    description:
      "A local-first multi-agent workspace for comparing responses and challenging assumptions.",
  },
  icons: {
    icon: [
      { url: "/favicon.ico", sizes: "any" },
      { url: "/icon.png", type: "image/png", sizes: "32x32" },
    ],
    apple: "/apple-icon.png",
  },
}

import { LayoutWrapper } from "@/components/layout-wrapper"
import { CookieBanner } from "@/components/cookie-banner"

export default function RootLayout({ children }: { children: React.ReactNode }) {
  return (
    <html
      lang="en"
      data-scroll-behavior="smooth"
      className={`${inter.variable} ${jetbrainsMono.variable} h-full antialiased`}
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
        <CookieBanner />
      </body>
    </html>
  )
}
