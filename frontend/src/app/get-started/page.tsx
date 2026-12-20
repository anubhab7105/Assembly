import Link from "next/link"
import { ArrowRight, CheckCircle2 } from "lucide-react"
import { BrandOrbMark } from "@/components/brand-orb-mark"
import { publicPageMetadata } from "@/lib/public-site"

export const metadata = publicPageMetadata(
  "/get-started",
  "Get started",
  "Clone Assembly and start the local browser workspace and FastAPI backend.",
)

function CodeBlock({ children }: { children: string }) {
  return (
    <pre className="overflow-x-auto rounded-xl border border-white/10 bg-black/50 p-4 text-sm leading-7 text-[#f5d79b]">
      <code>{children}</code>
    </pre>
  );
}

export default function GetStartedPage() {
  return (
    <main id="main-content" tabIndex={-1} className="min-h-full bg-[#080808] text-[#f4f0e8]">
      <div className="w-full px-6 pb-20 pt-8 sm:px-10 lg:px-14">
        <header className="flex items-center justify-between gap-4 border-b border-white/10 pb-6">
          <Link href="/" aria-label="Assembly home" className="flex items-center gap-2 text-lg font-semibold tracking-tight text-white">
            <BrandOrbMark style={{ width: 32, height: 32 }} />
            <span>Assembly</span>
          </Link>
        </header>

        <section className="pt-8 pb-8 sm:pt-14 sm:pb-12">
          <p className="mb-3 text-xs font-semibold uppercase tracking-[0.24em] text-[#eaa221] sm:mb-4">Run it on your machine</p>
          <h1 className="text-3xl font-semibold leading-tight tracking-tight sm:text-6xl">Run Assembly locally.</h1>
          <p className="mt-4 text-sm leading-7 text-white/65 sm:mt-5 sm:text-lg sm:leading-8">
            The hosted website introduces the project. The FastAPI backend and investigation workspace run on your machine; model inference uses the provider APIs for the keys you configure.
          </p>
          <div className="mt-6 flex flex-wrap gap-2.5 sm:mt-8 sm:gap-3">
            <a
              href="https://github.com/anubhab7105/Assembly"
              target="_blank"
              rel="noreferrer noopener"
              className="inline-flex min-h-10 items-center gap-2 rounded-full bg-[#eaa221] px-4 py-2 text-xs font-semibold text-black transition hover:bg-[#f2b94e] sm:min-h-12 sm:px-6 sm:py-3 sm:text-sm"
            >
              Open the Assembly repository <ArrowRight className="size-3.5 sm:size-4" />
            </a>
          </div>
        </section>

        <section id="installation" className="space-y-12 py-12">
          <div className="grid gap-4 sm:grid-cols-[72px_1fr]">
            <span className="text-sm font-semibold tracking-[0.2em] text-[#eaa221]">01</span>
            <div>
              <h2 className="text-2xl font-semibold">Install the prerequisites</h2>
              <p className="mb-4 mt-2 text-sm leading-7 text-white/60">Assembly needs Python 3.11+, Node.js 20.9+, npm, and Git.</p>
              <ul className="grid gap-3">
                <li className="flex items-center gap-3 text-sm text-white/80">
                  <CheckCircle2 className="size-4 shrink-0 text-[#eaa221]" /> Python 3.11 or newer
                </li>
                <li className="flex items-center gap-3 text-sm text-white/80">
                  <CheckCircle2 className="size-4 shrink-0 text-[#eaa221]" /> Node.js 20.9 or newer with npm
                </li>
                <li className="flex items-center gap-3 text-sm text-white/80">
                  <CheckCircle2 className="size-4 shrink-0 text-[#eaa221]" /> Git
                </li>
              </ul>
            </div>
          </div>

          <div className="grid gap-4 sm:grid-cols-[72px_1fr]">
            <span className="text-sm font-semibold tracking-[0.2em] text-[#eaa221]">02</span>
            <div>
              <h2 className="text-2xl font-semibold">Clone the repository</h2>
              <p className="mb-4 mt-2 text-sm leading-7 text-white/60">Open a terminal and clone the public repository.</p>
              <CodeBlock>{`git clone https://github.com/anubhab7105/Assembly.git
cd Assembly`}</CodeBlock>
            </div>
          </div>

          <div className="grid gap-4 sm:grid-cols-[72px_1fr]">
            <span className="text-sm font-semibold tracking-[0.2em] text-[#eaa221]">03</span>
            <div>
              <h2 className="text-2xl font-semibold">Run the local launcher</h2>
              <p className="mb-4 mt-2 text-sm leading-7 text-white/60">From the repository root, run the launcher for your platform. It checks prerequisites, creates the virtual environment, installs Python and npm dependencies, applies database migrations, and starts FastAPI plus the Next.js frontend together.</p>
              <div className="grid gap-3">
                <div>
                  <p className="mb-2 text-xs font-semibold uppercase tracking-[0.16em] text-white/45">Windows</p>
                  <CodeBlock>{".\\start_assembly.bat"}</CodeBlock>
                </div>
                <div>
                  <p className="mb-2 text-xs font-semibold uppercase tracking-[0.16em] text-white/45">macOS / Linux</p>
                  <CodeBlock>{"./start_assembly.sh"}</CodeBlock>
                </div>
              </div>
              <div className="mt-5 rounded-xl border border-[#eaa221]/25 bg-[#eaa221]/[0.07] p-5">
                <p className="text-xs font-semibold uppercase tracking-[0.18em] text-[#eaa221]">Workspace URL</p>
                <p className="mt-2 text-lg font-semibold text-white">http://127.0.0.1:3000/chat</p>
                <p className="mt-2 text-sm leading-6 text-white/55">Keep the terminal open while using Assembly. Press Ctrl+C there to stop both local services.</p>
              </div>
              <p className="mt-4 text-sm leading-7 text-white/60">This launcher runs the supported local browser workspace. Assembly also retains an optional stateless APP_MODE=web backend configuration for users who deliberately self-host and configure a remote API endpoint. The Tauri desktop shell is experimental, not a released or independently supported application.</p>
            </div>
          </div>
        </section>

        <section className="border-t border-white/10 pt-8">
          <h2 className="text-2xl font-semibold">Connect your model providers</h2>
          <p className="mt-3 text-sm leading-7 text-white/60">Once the local workspace opens, use Settings to add your own provider API keys. Assembly uses bring-your-own-key access; keep keys private and never paste them into source files, issues, or screenshots.</p>
          <p className="mt-5 text-sm text-white/45">Need more detail? The repository README and contributor guide contain the full development and testing instructions.</p>
          <div className="mt-7">
            <a
              href="https://github.com/anubhab7105/Assembly"
              target="_blank"
              rel="noreferrer noopener"
              className="inline-flex min-h-10 items-center gap-2 rounded-full bg-[#eaa221] px-4 py-2 text-xs font-semibold text-black transition hover:bg-[#f2b94e] sm:min-h-12 sm:px-6 sm:py-3 sm:text-sm"
            >
              View the source code <ArrowRight className="size-3.5 sm:size-4" />
            </a>
          </div>
        </section>
      </div>
    </main>
  );
}
