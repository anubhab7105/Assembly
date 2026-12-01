import type { Metadata } from "next"
import { LegalPageLayout } from "@/components/legal-page-layout"

export const metadata: Metadata = {
  title: "Terms of use",
  description:
    "Terms for the local-first Assembly multi-agent AI workspace, including BYOK provider usage and AI-output limitations.",
  alternates: { canonical: "/terms" },
}

export default function TermsPage() {
  return (
    <LegalPageLayout title="Terms of Use" lastUpdated="December 1, 2026">
      <section className="space-y-4">
        <h2 className="text-xl sm:text-2xl font-bold tracking-tight text-foreground border-b border-border/30 pb-3">
          What Assembly is
        </h2>
        <div className="rounded-xl border border-border/40 bg-card/30 p-6">
          <p className="text-sm sm:text-base text-muted-foreground leading-relaxed">
            Assembly is an experimental, local-first multi-agent AI workspace. The hosted website is an introduction and setup guide. The supported interactive workspace is run from a local repository checkout using the launcher, which starts the Next.js frontend and FastAPI backend together. Assembly does not require user registration or an Assembly account. A separately configured stateless hosted or self-hosted backend is an optional deployment mode, not the default public website experience.
          </p>
        </div>
      </section>

      <section className="space-y-4">
        <h2 className="text-xl sm:text-2xl font-bold tracking-tight text-foreground border-b border-border/30 pb-3">
          Bring your own provider access
        </h2>
        <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
          <div className="rounded-xl border border-border/40 bg-card/30 p-5 space-y-1.5">
            <h3 className="text-sm font-semibold text-foreground">API keys and accounts</h3>
            <p className="text-sm text-muted-foreground leading-relaxed">
              You supply and manage the API keys for the model and optional search providers you choose. You are responsible for keeping those keys private, securing your provider accounts, and using keys you are entitled to use. Assembly itself does not charge users for the application.
            </p>
          </div>
          <div className="rounded-xl border border-border/40 bg-card/30 p-5 space-y-1.5">
            <h3 className="text-sm font-semibold text-foreground">Third-party pricing and limits</h3>
            <p className="text-sm text-muted-foreground leading-relaxed">
              Providers control their own pricing, free or paid tiers, billing, quotas, rate limits, acceptable-use terms, and model availability. A provider may charge you under your account or plan. Those charges and provider terms are between you and that provider, not Assembly.
            </p>
          </div>
          <div className="rounded-xl border border-border/40 bg-card/30 p-5 space-y-1.5">
            <h3 className="text-sm font-semibold text-foreground">Questions, context, and attachments</h3>
            <p className="text-sm text-muted-foreground leading-relaxed">
              You are responsible for the questions, context, and supported text/source attachments you submit, including ensuring you have permission to share them with the configured model and search providers. Do not submit secrets or sensitive information unless you have reviewed the relevant provider terms.
            </p>
          </div>
          <div className="rounded-xl border border-border/40 bg-card/30 p-5 space-y-1.5">
            <h3 className="text-sm font-semibold text-foreground">Local storage and deletion</h3>
            <p className="text-sm text-muted-foreground leading-relaxed">
              Browser history, settings, and saved keys remain in browser storage unless you configure a remote backend or use a separate supported route. You can remove local records through the UI or browser site-data controls. Clearing site data can permanently delete local history and settings; it does not delete data already sent to external providers.
            </p>
          </div>
        </div>
      </section>

      <div className="grid grid-cols-1 md:grid-cols-2 gap-6">
        <section className="space-y-3 rounded-xl border border-border/40 bg-card/20 p-6">
          <h2 className="text-lg sm:text-xl font-bold tracking-tight text-foreground border-b border-border/30 pb-2">
            AI-generated outputs
          </h2>
          <p className="text-sm text-muted-foreground leading-relaxed">
            Assembly coordinates independent first-pass responses, comparison, challenge rounds, optional research, heuristic consensus evaluation, and final synthesis. Outputs can be incorrect, incomplete, outdated, biased, or unsupported. Sources may be absent, unavailable, or misinterpreted. A consensus score is a heuristic and is not a calibrated probability of correctness. Assembly does not guarantee accuracy, completeness, or fitness for a particular purpose. Independently verify important information, especially for medical, legal, financial, safety, or security-critical decisions.
          </p>
        </section>
        <section className="space-y-3 rounded-xl border border-border/40 bg-card/20 p-6">
          <h2 className="text-lg sm:text-xl font-bold tracking-tight text-foreground border-b border-border/30 pb-2">
            Use of the application
          </h2>
          <p className="text-sm text-muted-foreground leading-relaxed">
            Use only keys and data you are authorized to use. Follow each provider&apos;s published terms, acceptable-use policies, and rate limits. Do not abuse the application or its APIs, evade provider limits, or submit data that you do not have permission to share. Keep your local development environment and API credentials secure.
          </p>
        </section>
      </div>

      <div className="grid grid-cols-1 md:grid-cols-2 gap-6">
        <section className="space-y-3 rounded-xl border border-border/40 bg-card/20 p-6">
          <h2 className="text-lg sm:text-xl font-bold tracking-tight text-foreground border-b border-border/30 pb-2">
            Intellectual property
          </h2>
          <p className="text-sm text-muted-foreground leading-relaxed">
            You retain rights you hold in the questions and materials you submit. Treatment of generated outputs may depend on applicable law and the terms of the underlying model providers. Review those provider terms before using outputs.
          </p>
        </section>
        <section className="space-y-3 rounded-xl border border-border/40 bg-card/20 p-6">
          <h2 className="text-lg sm:text-xl font-bold tracking-tight text-foreground border-b border-border/30 pb-2">
            Limitation of liability
          </h2>
          <p className="text-sm text-muted-foreground leading-relaxed">
            Assembly is provided &ldquo;as is&rdquo; without warranty of any kind. Under no circumstances will the operators of Assembly be liable for any direct, indirect, incidental, special, or consequential damages resulting from the use or inability to use this research platform.
          </p>
        </section>
      </div>

      <section className="space-y-3 rounded-xl border border-border/40 bg-card/20 p-6">
        <h2 className="text-lg sm:text-xl font-bold tracking-tight text-foreground border-b border-border/30 pb-2">
          Governing law &amp; disputes
        </h2>
        <p className="text-sm text-muted-foreground leading-relaxed">
          These terms are governed by the laws of India. Any disputes arising out of or in connection with these terms shall be subject to the exclusive jurisdiction of the competent courts in Kolkata, West Bengal, India.
        </p>
      </section>
    </LegalPageLayout>
  )
}
