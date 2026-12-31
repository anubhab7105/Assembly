"use client";

import { useEffect, useState } from "react";
import Link from "next/link";
import { ArrowLeft, BadgeCheck, ShieldAlert } from "lucide-react";
import { LandingHeader } from "@/components/landing-header";
import { LandingFooter } from "@/components/landing-footer";
import { getContributorRecognitionTier } from "@/lib/contributor-recognition";
import "../recognition.css";

type VerificationState = "loading" | "valid" | "invalid" | "error";

export default function VerifyRecognitionPage() {
  const [state, setState] = useState<VerificationState>("loading");
  const [detail, setDetail] = useState("Checking public GitHub data…");

  useEffect(() => {
    let active = true;

    async function check() {
      const params = new URLSearchParams(window.location.search);
      const login = params.get("user") || "";
      const badgeId = params.get("id") || "";
      const issuedCount = Number(params.get("count") || "0");
      const badgeIdMatch = /^ASM-([1-9]\\d*)-([1-9]\\d*)$/.exec(badgeId);
      const accountId = badgeIdMatch ? Number(badgeIdMatch[1]) : Number.NaN;
      const badgeCount = badgeIdMatch ? Number(badgeIdMatch[2]) : Number.NaN;

      if (
        !login ||
        !badgeIdMatch ||
        !Number.isSafeInteger(accountId) ||
        accountId < 1 ||
        !Number.isSafeInteger(badgeCount) ||
        badgeCount !== issuedCount ||
        !Number.isSafeInteger(issuedCount) ||
        issuedCount < 1
      ) {
        await Promise.resolve();
        if (active) {
          setState("invalid");
          setDetail("The badge reference, issue count, or GitHub username is missing or invalid.");
        }
        return;
      }

      const issuedTier = getContributorRecognitionTier(issuedCount);
      if (!issuedTier) {
        await Promise.resolve();
        if (active) {
          setState("invalid");
          setDetail("This badge does not match a recognised contribution level.");
        }
        return;
      }

      try {
        let profile: { id: number; login: string } | null = null;
        const profileResponse = await fetch(
          `https://api.github.com/user/${accountId}`,
          { headers: { Accept: "application/vnd.github+json" } },
        );
        if (profileResponse.ok) {
          profile = (await profileResponse.json()) as { id: number; login: string };
        } else if (profileResponse.status === 404) {
          throw new Error("GitHub account could not be found.");
        } else if (profileResponse.status === 403 || profileResponse.status === 429) {
          throw new Error("GitHub API rate limit reached. Please try again later.");
        } else {
          throw new Error("GitHub account lookup is temporarily unavailable.");
        }

        const query = `repo:anubhab7105/Assembly is:pr is:merged author:${profile.login} base:main`;
        const prsResponse = await fetch(
          `https://api.github.com/search/issues?q=${encodeURIComponent(query)}&per_page=1`,
          { headers: { Accept: "application/vnd.github+json" } },
        );
        if (!prsResponse.ok) {
          throw new Error("GitHub contribution data is temporarily unavailable.");
        }

        const prs = (await prsResponse.json()) as {
          total_count?: number;
          incomplete_results?: boolean;
        };
        if (prs.incomplete_results) {
          throw new Error("GitHub contribution data is temporarily unavailable. Please try again later.");
        }

        const currentCount = prs.total_count ?? 0;
        const matches =
          badgeId === `ASM-${profile.id}-${issuedCount}` &&
          currentCount >= issuedCount;

        if (active) {
          setState(matches ? "valid" : "invalid");
          setDetail(
            matches
              ? `This ${issuedTier.name} badge was issued to @${profile.login} with ${issuedCount} merged pull requests. The account ID matches, and the account currently has ${currentCount} merged pull requests.`
              : "The badge reference does not match the public GitHub account ID and merged contribution record.",
          );
        }
      } catch (cause) {
        if (active) {
          setState("error");
          setDetail(
            cause instanceof Error ? cause.message : "Verification could not be completed.",
          );
        }
      }
    }

    void check();
    return () => {
      active = false;
    };
  }, []);

  const heading =
    state === "loading"
      ? "Checking badge…"
      : state === "valid"
        ? "Public data matched"
        : state === "error"
          ? "Verification unavailable"
          : "Badge not verified";

  return (
    <main className="assembly-recognition-page">
      <LandingHeader />
      <section className="recognition-hero recognition-verify-hero">
        <div className="recognition-hero-content">
          <span className="recognition-eyebrow">ASSEMBLY COMMUNITY / PUBLIC RECORD</span>
          <h1>
            Proof in
            <br />
            <em>every pull request.</em>
          </h1>
          <p>Verify the public contribution record attached to an Assembly recognition badge.</p>
        </div>
      </section>
      <section id="main-content" tabIndex={-1} className="recognition-content">
        <div className="recognition-container recognition-verify-container">
          <div className={`recognition-verify-card recognition-verify-${state}`}>
            <div className="recognition-verify-icon">
              {state === "valid" ? (
                <BadgeCheck size={34} aria-hidden="true" />
              ) : (
                <ShieldAlert size={34} aria-hidden="true" />
              )}
            </div>
            <div className="recognition-verify-copy">
              <span className="recognition-eyebrow">BADGE VERIFICATION</span>
              <h2>{heading}</h2>
              <p>{detail}</p>
            </div>
            <div className="recognition-verify-note">
              This is a public-data consistency check, not a cryptographically signed certificate.
              It does not authenticate account ownership.
            </div>
            <div className="recognition-verify-actions">
              <Link href="/contributors" className="recognition-verify-back">
                <ArrowLeft size={15} aria-hidden="true" /> Contributors
              </Link>
              <Link href="/recognition" className="recognition-primary">
                Get your badge <BadgeCheck size={16} aria-hidden="true" />
              </Link>
            </div>
          </div>
        </div>
      </section>
      <LandingFooter />
    </main>
  );
}
