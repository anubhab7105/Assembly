import type { ReactNode } from "react"
import { publicPageMetadata } from "@/lib/public-site"

export const metadata = publicPageMetadata(
  "/science",
  "Science",
  "Read the research behind Assembly’s multi-agent approach.",
)

export default function ScienceLayout({ children }: { children: ReactNode }) {
  return children
}
