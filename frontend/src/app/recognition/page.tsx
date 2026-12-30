import { LandingHeader } from "@/components/landing-header";
import { LandingFooter } from "@/components/landing-footer";
import { RecognitionClient } from "./recognition-client";
import { publicPageMetadata } from "@/lib/public-site";
import "./recognition.css";

export const metadata = publicPageMetadata(
  "/recognition",
  "Contributor Recognition",
  "Check Assembly contribution eligibility and create a shareable contributor badge.",
);

export default function RecognitionPage() {
  return (
    <main className="assembly-recognition-page">
      <LandingHeader />
      <section className="recognition-hero">
        <span className="recognition-eyebrow">Made possible by the community</span>
        <h1>Your contributions.<br /><em>Recognised.</em></h1>
        <p>Check your merged contributions to Assembly and create a badge that celebrates your place in the community.</p>
      </section>
      <section id="main-content" tabIndex={-1} className="recognition-content">
        <div className="recognition-container">
          <div className="recognition-section-heading"><span className="recognition-eyebrow">Contributor badges</span><h2>Claim your recognition<span>.</span></h2><p>Enter your GitHub username to check eligibility. Your badge is generated in your browser and downloaded as a PNG.</p></div>
          <RecognitionClient />
          <div className="recognition-achievements">
            <h2>Achievement levels</h2>
            <div><strong>First Contribution</strong><span>1 merged PR</span></div>
            <div><strong>Active Contributor</strong><span>5 merged PRs</span></div>
            <div><strong>Dedicated Contributor</strong><span>10 merged PRs</span></div>
            <div><strong>Community Builder</strong><span>Maintainer-approved community contribution · issued separately</span></div>
          </div>
        </div>
      </section>
      <LandingFooter />
    </main>
  );
}
