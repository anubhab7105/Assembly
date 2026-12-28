import { LegalPageLayout } from "@/components/legal-page-layout"
import { publicPageMetadata } from "@/lib/public-site"

export const metadata = publicPageMetadata(
  "/cookies",
  "Cookie policy",
  "How the Assembly frontend uses browser storage and how that differs from cookies and hosting-provider logs.",
)

const ROWS: [string, string, string][] = [
  ["Application cookies", "The Assembly frontend does not intentionally set application cookies as part of its normal user flow. The hosted site no longer displays a cookie notice or consent banner.", "Use your browser's site-data controls to inspect or clear cookies for the site."],
  ["IndexedDB", "Primary browser storage for saved provider credentials, investigation history, settings, usage information, and the privacy acknowledgment. History and settings are not encrypted by Assembly. By default, new keys are not encrypted either and do not require a passphrase; you can add one in Settings to encrypt them (legacy passphrase-encrypted v3/v2 records support a one-time migration or forgetting/re-adding). Anyone with access to the browser profile/OS account or same-origin JavaScript may be able to read keys saved without a passphrase, and a script on the page can read encrypted keys while they are unlocked.", "Use the in-app controls where available, export data before removal, or clear browser site data. Clearing site data can permanently remove these records."],
  ["localStorage", "Fallback when IndexedDB is unavailable, also for saved keys, which are encrypted only if you add a passphrase. It also holds small UI preferences, results of key checks with a one-way key fingerprint and, while encrypted keys are in IndexedDB, a note that says so. Older versions stored an assembly:cookie-choice value for the informational notice; the current frontend no longer reads or writes that legacy value.", "Clear this site's local storage or all site data in your browser."],
  ["Hosting and network logs", "Hosting, CDN, reverse-proxy, and network providers may process IP addresses, request metadata, and operational traffic under their own policies. Those logs are not browser cookies or Assembly localStorage.", "Controlled by the relevant hosting or network provider; review its policy and retention controls."],
  ["Model and search providers", "When you run an investigation, configured model providers receive the inputs required for inference. When research is performed, search providers may receive the full investigation question. This is external processing, not browser cookie storage.", "Review each provider's terms and account controls. Clearing browser data does not delete information already sent to those services."],
]

export default function CookiesPage() {
  return (
    <LegalPageLayout title="Cookie Policy" lastUpdated="December 26, 2026">
      <section className="space-y-4">
        <h2 className="text-xl sm:text-2xl font-bold tracking-tight text-foreground border-b border-border/30 pb-3">
          Cookies and the local-first workspace
        </h2>
        <div className="rounded-xl border border-border/40 bg-card/30 p-6 space-y-3">
          <p className="text-sm sm:text-base text-muted-foreground leading-relaxed">
            The Assembly frontend does not intentionally set application cookies for its normal workspace flow. The hosted introduction and setup site no longer displays a cookie notice or consent banner. This policy remains available to explain the difference between browser cookies, local browser storage, and processing by hosting or external providers.
          </p>
          <p className="text-sm sm:text-base text-muted-foreground leading-relaxed">
            This statement describes the Assembly frontend only. It does not establish that a hosting platform, CDN, browser extension, or external provider never uses cookies or other identifiers. Those services operate under their own policies.
          </p>
        </div>
      </section>

      <section className="space-y-4">
        <h2 className="text-xl sm:text-2xl font-bold tracking-tight text-foreground border-b border-border/30 pb-3">
          Browser storage is not a cookie
        </h2>
        <p className="text-sm sm:text-base text-muted-foreground leading-relaxed">
          Cookies are values managed by the browser&apos;s cookie mechanism and can be attached to matching network requests. IndexedDB is a browser database for structured records. localStorage is a key/value store scoped to a site origin. Assembly uses IndexedDB with a localStorage fallback for application data; these stores are separate from cookies and remain subject to browser storage and privacy settings.
        </p>
        <div className="overflow-hidden rounded-xl border border-border/40 bg-card/20">
          <div className="overflow-x-auto">
            <table className="w-full text-left text-sm">
              <thead className="border-b border-border/40 bg-muted/40 font-semibold text-foreground">
                <tr>
                  <th scope="col" className="p-4 sm:px-6">Mechanism</th>
                  <th scope="col" className="p-4 sm:px-6">Use</th>
                  <th scope="col" className="p-4 sm:px-6">How to remove or manage</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-border/30">
                {ROWS.map(([name, purpose, removal]) => (
                  <tr key={name} className="hover:bg-muted/10 transition-colors">
                    <td className="p-4 sm:px-6 font-mono text-xs sm:text-sm font-medium text-foreground align-top">{name}</td>
                    <td className="p-4 sm:px-6 text-muted-foreground leading-relaxed align-top">{purpose}</td>
                    <td className="p-4 sm:px-6 text-muted-foreground leading-relaxed align-top">{removal}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </div>
      </section>

      <div className="grid grid-cols-1 md:grid-cols-2 gap-6">
        <section className="space-y-3 rounded-xl border border-border/40 bg-card/20 p-6">
          <h2 className="text-lg sm:text-xl font-bold tracking-tight text-foreground border-b border-border/30 pb-2">
            Inspect and clear browser data
          </h2>
          <p className="text-sm text-muted-foreground leading-relaxed">
            Open your browser&apos;s Developer Tools and inspect Application or Storage. Cookies, IndexedDB, and localStorage appear in separate sections. Remove records in the app where supported, export history before clearing it, or use the browser&apos;s site-data controls to remove browser-held records. Clearing site data can permanently delete history and settings.
          </p>
        </section>
        <section className="space-y-3 rounded-xl border border-border/40 bg-card/20 p-6">
          <h2 className="text-lg sm:text-xl font-bold tracking-tight text-foreground border-b border-border/30 pb-2">
            External services
          </h2>
          <p className="text-sm text-muted-foreground leading-relaxed">
            Provider and hosting logs are outside the browser&apos;s local storage and are governed by the relevant provider&apos;s policies. Removing browser data does not remove information already received by model providers, search services, or hosting infrastructure.
          </p>
        </section>
      </div>
    </LegalPageLayout>
  )
}
