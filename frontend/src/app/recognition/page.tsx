import Link from "next/link";
import { ArrowLeft, ArrowUpRight } from "lucide-react";
import { LandingHeader } from "@/components/landing-header";
import { LandingFooter } from "@/components/landing-footer";
import { RecognitionClient } from "./recognition-client";
import {
  CONTRIBUTOR_RECOGNITION_TIERS,
} from "@/lib/contributor-recognition";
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
        <div className="recognition-hero-content">
          <Link className="recognition-back-link" href="/contributors">
            <ArrowLeft size={15} aria-hidden="true" />
            Contributors
          </Link>
          <span className="recognition-eyebrow">ASSEMBLY COMMUNITY / CONTRIBUTOR SERIES</span>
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
        <div className="recognition-hero-art" aria-hidden="true">
          <div className="recognition-orbit recognition-orbit-one" />
          <div className="recognition-orbit recognition-orbit-two" />
          <div className="recognition-orbit recognition-orbit-three" />
          <div className="recognition-orbit-core">
            <span>ASSEMBLY</span>
            <strong>✳</strong>
            <small>BUILT TOGETHER</small>
          </div>
          <i className="recognition-orbit-dot recognition-orbit-dot-one" />
          <i className="recognition-orbit-dot recognition-orbit-dot-two" />
          <i className="recognition-orbit-dot recognition-orbit-dot-three" />
        </div>
      </section>

      <section id="main-content" tabIndex={-1} className="recognition-content">
        <div className="recognition-container">
          <div className="recognition-section-heading">
            <div>
              <span className="recognition-eyebrow">FOUR LEVELS / ONE CURRENT BADGE</span>
              <h2>Every contribution <em>counts.</em></h2>
            </div>
            <p>
              Your badge is based on the latest verified total of merged pull requests
              into Assembly&apos;s main branch. You can download one current level at a time.
            </p>
          </div>

          <div className="recognition-tier-guide" aria-label="Contributor recognition levels">
            {CONTRIBUTOR_RECOGNITION_TIERS.map((tier, index) => (
              <article
                className={\`recognition-tier-guide-card recognition-tier-guide-card--\${tier.id}\`}
                key={tier.id}
              >
                <span className="recognition-tier-guide-number">0{index + 1}</span>
                <span className="recognition-tier-guide-name">{tier.name}</span>
                <strong>{tier.range}</strong>
              </article>
            ))}
          </div>

          <div id="claim" className="recognition-claim-section">
            <div className="recognition-claim-copy">
              <span className="recognition-eyebrow">YOUR CONTRIBUTION RECORD</span>
              <h2>Make it <em>official.</em></h2>
              <p>
                Enter your GitHub username. We&apos;ll check the public contribution
                record and generate a certificate with a QR code that opens its
                verification page.
              </p>
              <div className="recognition-claim-footnote">
                <span>01</span> Check your account
                <span>02</span> See your current level
                <span>03</span> Download your badge
              </div>
            </div>
            <RecognitionClient />
          </div>

          <div className="recognition-page-footer">
            <span>PART OF THE ASSEMBLY CONTRIBUTORS COMMUNITY</span>
            <Link href="/contributors">
              Meet the contributors <ArrowUpRight size={15} aria-hidden="true" />
            </Link>
          </div>
        </div>
      </section>
      <LandingFooter />
    </main>
  );
}
