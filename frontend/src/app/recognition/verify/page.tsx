"use client";

import { useEffect, useState } from "react";
import Link from "next/link";
import { LandingHeader } from "@/components/landing-header";
import { LandingFooter } from "@/components/landing-footer";
import { BadgeCheck, ShieldAlert } from "lucide-react";
import "../recognition.css";

type State = "loading" | "valid" | "invalid" | "error";

export default function VerifyRecognitionPage() {
  const [state, setState] = useState<State>("loading");
  const [detail, setDetail] = useState("Checking public GitHub data…");
  useEffect(() => {
    let active = true;
    async function check() {
      const params = new URLSearchParams(window.location.search);
      const login = params.get("user") || "";
      const badgeId = params.get("id") || "";
      const issuedCount = Number(params.get("count") || "0");
      if (!login || !badgeId || !Number.isInteger(issuedCount) || issuedCount < 1) {
        await Promise.resolve();
        if (active) {
          setState("invalid");
          setDetail("The badge reference, issue count, or GitHub username is missing or invalid.");
        }
        return;
      }
      try {
        const response = await fetch(`https://api.github.com/users/${encodeURIComponent(login)}`, { headers: { Accept: "application/vnd.github+json" } });
        if (!response.ok) throw new Error("GitHub profile could not be found.");
        const profile = await response.json() as { id: number; login: string };
        const query = `repo:anubhab7105/Assembly is:pr is:merged author:${profile.login} base:main`;
        const prsResponse = await fetch(`https://api.github.com/search/issues?q=${encodeURIComponent(query)}&per_page=1`, { headers: { Accept: "application/vnd.github+json" } });
        if (!prsResponse.ok) throw new Error("GitHub contribution data is temporarily unavailable.");
        const prs = await prsResponse.json() as { total_count?: number; incomplete_results?: boolean };
        if (prs.incomplete_results) throw new Error("GitHub contribution data is temporarily unavailable. Please try again later.");
        const count = prs.total_count ?? 0;
        const valid = badgeId === `ASM-${profile.id}-${issuedCount}` && count >= issuedCount;
        if (active) { setState(valid ? "valid" : "invalid"); setDetail(valid ? `@ ${profile.login} had at least ${issuedCount} merged pull request(s) when this badge was issued and currently has ${count}. The public account ID and minimum contribution count match this reference.` : "The badge reference does not match the current public GitHub account ID and merged contribution count."); }
      } catch (cause) {
        if (active) { setState("error"); setDetail(cause instanceof Error ? cause.message : "Verification could not be completed."); }
      }
    }
    void check();
    return () => { active = false; };
  }, []);
  return <main className="assembly-recognition-page"><LandingHeader /><section className="recognition-hero"><span className="recognition-eyebrow">Assembly recognition</span><h1>Badge <em>verification.</em></h1><p>Check the public GitHub account and merged contribution data associated with an Assembly badge.</p></section><section id="main-content" tabIndex={-1} className="recognition-content"><div className="recognition-container"><div className="recognition-panel recognition-results"><div className="recognition-profile">{state === "valid" ? <BadgeCheck size={34} color="#eaa221" /> : <ShieldAlert size={34} color="#eaa221" />}<div><strong>{state === "loading" ? "Checking badge…" : state === "valid" ? "Public data matched" : state === "error" ? "Verification unavailable" : "Badge not verified"}</strong><span>{detail}</span></div></div><p className="recognition-disclaimer">This check is not a cryptographic certificate and does not authenticate account ownership or program affiliation. GitHub&apos;s public API and search index may be rate-limited or delayed.</p><Link className="recognition-primary" href="/recognition">Create a contributor badge</Link></div></div></section><LandingFooter /></main>;
}
