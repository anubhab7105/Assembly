import type { Metadata } from "next"
import { LegalPageLayout } from "@/components/legal-page-layout"

export const metadata: Metadata = {
  title: "Privacy policy",
  description:
    "How Assembly stores browser data, processes local and deployed remote requests, and shares inputs with model and search providers.",
  alternates: { canonical: "/privacy" },
}

export default function PrivacyPage() {
  return (
    <LegalPageLayout title="Privacy Policy" lastUpdated="December 2, 2026">
      <section className="space-y-4">
        <h2 className="text-xl sm:text-2xl font-bold tracking-tight text-foreground border-b border-border/30 pb-3">
          The short version
        </h2>
        <div className="grid grid-cols-1 md:grid-cols-2 gap-4 pt-2">
          <div className="rounded-xl border border-border/40 bg-card/40 p-5 space-y-2">
            <h3 className="text-sm font-semibold text-foreground">Local-first workspace</h3>
            <p className="text-sm text-muted-foreground leading-relaxed">
              Assembly&apos;s source-controlled default workflow is local-first: the repository launcher starts the browser workspace and FastAPI backend on your machine. A deployed frontend can also be configured to use a remote backend.
            </p>
          </div>
          <div className="rounded-xl border border-border/40 bg-card/40 p-5 space-y-2">
            <h3 className="text-sm font-semibold text-foreground">Local browser key storage</h3>
            <p className="text-sm text-muted-foreground leading-relaxed">
              New provider keys are stored locally in this browser profile without application-level encryption or a separate vault password. Anyone with access to this profile or same-origin JavaScript may be able to read them.
            </p>
          </div>
          <div className="rounded-xl border border-border/40 bg-card/40 p-5 space-y-2">
            <h3 className="text-sm font-semibold text-foreground">External inference and research</h3>
            <p className="text-sm text-muted-foreground leading-relaxed">
              Model providers receive the inputs required for inference. When research runs, search providers may receive the full investigation question. Those services apply their own data policies.
            </p>
          </div>
          <div className="rounded-xl border border-border/40 bg-card/40 p-5 space-y-2">
            <h3 className="text-sm font-semibold text-foreground">No Assembly account</h3>
            <p className="text-sm text-muted-foreground leading-relaxed">
              Assembly does not require registration or a user account. History and settings are stored in browser storage. A deployed frontend configured for the hosted API sends active request data to that remote backend, which is stateless.
            </p>
          </div>
        </div>
      </section>

      <section className="space-y-4">
        <h2 className="text-xl sm:text-2xl font-bold tracking-tight text-foreground border-b border-border/30 pb-3">
          Deployment and request flow
        </h2>
        <div className="space-y-3 text-sm sm:text-base text-muted-foreground leading-relaxed">
          <p>
            The repository&apos;s default supported workflow is local-first: users clone the repository and run the local launcher, which starts the Next.js frontend and FastAPI backend together. The frontend sends preflight and investigation requests to that local backend over loopback. The deployment guide documents a Vercel setup that runs the workspace against a separately deployed stateless FastAPI backend; visitors using a deployment configured this way send request data to that remote endpoint.
          </p>
          <p>
            As described in the deployment guide, configure the Vercel frontend with NEXT_PUBLIC_API_URL pointing to the Render backend and NEXT_PUBLIC_APP_MODE=web. In that configuration, /chat sends preflight, key-test, and investigation requests to the configured remote backend. This documented deployment path is distinct from running a local checkout, which uses the local FastAPI service. Other deployments can configure a different backend. Browser requests follow that configured API URL; the frontend does not enforce the URL scheme. Configure every remote backend with HTTPS (`https://`); an `http://` remote URL sends request data, including provider keys, without transport encryption.
          </p>
          <p>
            Preflight requests include all saved model-provider keys, independently of model selection. A key-test request includes only the provider key being tested. An investigation request includes all saved model-provider keys. A saved Tavily key is included only when Web Sources is active. The backend uses submitted credentials for the active request and does not persist submitted web keys in an Assembly application database or on application disk.
          </p>
        </div>
      </section>

      <section className="space-y-4">
        <h2 className="text-xl sm:text-2xl font-bold tracking-tight text-foreground border-b border-border/30 pb-3">
          Browser storage and credentials
        </h2>
        <div className="grid grid-cols-1 md:grid-cols-2 gap-6">
          <div className="space-y-2 rounded-xl border border-border/40 bg-card/20 p-6">
            <h3 className="text-base font-semibold text-foreground">Provider keys</h3>
            <p className="text-sm text-muted-foreground leading-relaxed">
              New provider keys are saved as local browser-profile data in IndexedDB with a localStorage fallback. Assembly does not encrypt these new records or require a separate vault passphrase. Protect the operating-system account and browser profile because anyone with access to them may be able to read the saved keys.
            </p>
            <p className="text-sm text-muted-foreground leading-relaxed">
              Existing passphrase-encrypted vaults are migrated only after a one-time unlock with the previous passphrase. If you do not know it, use Forget keys and add your provider keys again. Legacy plaintext records are migrated automatically. Same-origin JavaScript, including injected script in an XSS incident, can access saved keys while the workspace is open. A failed cleanup after migration can leave a copy of the old encrypted ciphertext in browser storage. Removing a key clears remaining legacy encrypted records before committing the deletion; if cleanup fails, removal fails and the key remains saved so you can retry. If storage fails during removal, a key may remain saved; clearing site data removes browser-held records.
            </p>
          </div>
          <div className="space-y-2 rounded-xl border border-border/40 bg-card/20 p-6">
            <h3 className="text-base font-semibold text-foreground">History and settings</h3>
            <p className="text-sm text-muted-foreground leading-relaxed">
              Investigation history, settings, usage information, and the privacy acknowledgment are stored in browser IndexedDB with a localStorage fallback. History and settings are not encrypted by Assembly. Browser storage can be read by same-origin JavaScript and may be cleared by browser settings, privacy tools, device policies, or a user clearing site data.
            </p>
            <p className="text-sm text-muted-foreground leading-relaxed">
              Use in-app delete controls and export data where available before clearing site data or changing browser profiles. Browser storage is not cross-device backup. Clearing site data can permanently remove saved history and settings.
            </p>
          </div>
        </div>
      </section>

      <section className="space-y-4">
        <h2 className="text-xl sm:text-2xl font-bold tracking-tight text-foreground border-b border-border/30 pb-3">
          Inputs sent to external providers
        </h2>
        <div className="space-y-3 text-sm sm:text-base text-muted-foreground leading-relaxed">
          <p>
            Selected model providers receive prompts, context, and supported attachment contents needed to perform their inference requests. The configured model-provider integrations currently include Google Gemini, Groq, Cerebras, OpenRouter, Mistral, NVIDIA, and Hugging Face. The configured catalog in models.yaml is the source of truth and may change. Each provider controls its own retention, training, billing, and acceptable-use terms.
          </p>
          <p>
            When the Researcher role performs a search, the full investigation question may be sent to search providers used by the router: Tavily, Wikipedia, arXiv, Semantic Scholar, and DuckDuckGo. The router orders these providers according to question type and can fall back after errors; search is conditional and may return no results. A configured Tavily key is optional.
          </p>
          <p>
            The Assembly application logs operational metadata such as run identifiers, tiers, timings, counts, and search-query lengths. It is not intended to log raw request bodies, full search-query text, or API key values. Hosting, CDN, reverse-proxy, and network providers may process traffic and retain operational logs under their own policies.
          </p>
        </div>
      </section>

      <section className="space-y-4">
        <h2 className="text-xl sm:text-2xl font-bold tracking-tight text-foreground border-b border-border/30 pb-3">
          File attachments
        </h2>
        <p className="text-sm sm:text-base text-muted-foreground leading-relaxed">
          The current chat composer accepts up to five text/source files, with a maximum of 256 KiB per file and 384 KiB combined. It supports text and source/configuration formats; PDF, DOCX, images, and OCR are not supported by this composer. Attachment contents are sent to the configured Assembly backend during the active investigation and may be included in selected model-provider requests. Browser history retains attachment filename, media type, and size metadata, not the file body.
        </p>
      </section>

      <section className="space-y-4">
        <h2 className="text-xl sm:text-2xl font-bold tracking-tight text-foreground border-b border-border/30 pb-3">
          Processing and storage boundaries
        </h2>
        <p className="text-sm sm:text-base text-muted-foreground leading-relaxed">
          The local chat run and the deployed stateless APP_MODE=web run process active investigation data in their configured backend&apos;s memory. They do not persist request questions, answers, attachment contents, or submitted web keys in an Assembly application database or on application disk. Separate desktop/development execution-history routes can store records in local SQLite when those routes are used; this database is not encrypted at rest by Assembly. The Tauri shell remains experimental and is not a released or independently supported product.
        </p>
        <p className="text-sm sm:text-base text-muted-foreground leading-relaxed">
          Assembly does not require user registration or an Assembly account. Removing local browser data does not delete information already received by model providers, search services, or hosting infrastructure. Assembly cannot control those external services&apos; retention or deletion practices.
        </p>
      </section>

      <section className="space-y-4">
        <h2 className="text-xl sm:text-2xl font-bold tracking-tight text-foreground border-b border-border/30 pb-3">
          Managing and deleting your data
        </h2>
        <ul className="list-disc pl-6 space-y-2 text-sm sm:text-base text-muted-foreground leading-relaxed">
          <li>Remove saved provider keys in Settings. If browser storage fails during removal, a copy may remain; clearing browser site data removes the browser-held copy.</li>
          <li>Delete saved investigations through the History interface. Export history before clearing site data or switching browser profiles.</li>
          <li>Use your browser&apos;s site-data controls to clear IndexedDB, localStorage, and any cookies associated with the site.</li>
          <li>Contact external providers directly for information they have already received; Assembly cannot delete their records on your behalf.</li>
        </ul>
      </section>

      <section className="space-y-3 rounded-xl border border-border/40 bg-card/20 p-6">
        <h2 className="text-lg sm:text-xl font-bold tracking-tight text-foreground border-b border-border/30 pb-2">
          Before you submit information
        </h2>
        <p className="text-sm text-muted-foreground leading-relaxed">
          Review the current terms of each configured model, search, and hosting provider before submitting information that is personal, confidential, or sensitive. Do not rely on Assembly&apos;s local-first architecture as a promise that inputs never leave your machine: model inference and optional research require external provider requests.
        </p>
      </section>
    </LegalPageLayout>
  )
}
