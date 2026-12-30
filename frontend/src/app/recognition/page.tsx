import { ArrowUpRight } from "lucide-react";
import { LandingHeader } from "@/components/landing-header";
import { LandingFooter } from "@/components/landing-footer";
import { RecognitionClient } from "./recognition-client";
import { RecognitionContributionBackdrop } from "./recognition-contribution-backdrop";
import { publicPageMetadata } from "@/lib/public-site";
import "./recognition.css";

export const metadata = publicPageMetadata(
  "/recognition",
  "Contributor Recognition",
  "Verify your merged Assembly pull requests and download your current contributor recognition badge.",
);

export default function RecognitionPage() {
  return (
    <main className="assembly-recognition-page">
      <LandingHeader />
      <section className="recognition-hero">
        <RecognitionContributionBackdrop />
        <div className="recognition-hero-content">
          <h1>
            Good work
            <br />
            <em>leaves a mark.</em>
          </h1>
          <p>
            Every merged pull request moves Assembly forward. Check your contributions
            and claim the recognition that reflects your current work.
          </p>
          <a className="recognition-hero-link" href="#claim">
            Find my recognition <ArrowUpRight size={17} aria-hidden="true" />
          </a>
        </div>
      </section>

      <section id="main-content" tabIndex={-1} className="recognition-content">
        <div className="recognition-container">
          <div id="claim" className="recognition-claim-section">
            <div className="recognition-claim-copy">
              <h2>Make it <em>official.</em></h2>
              <p>
                Enter your GitHub username. We&apos;ll check the public contribution
                record and generate a certificate with a QR code that opens its
                verification page.
              </p>
            </div>
            <RecognitionClient />
          </div>
        </div>
      </section>
      <LandingFooter />
    </main>
  );
}
