"use client";

import { useMemo, useState } from "react";
import { ArrowDownToLine, ArrowUpRight, BadgeCheck, GitBranch, ShieldCheck } from "lucide-react";

const REPOSITORY = "anubhab7105/Assembly";
const PROGRAMS = ["OSDC's WOC 2027", "ECWOC 27", "SWOC 27", "Open Source Enthusiast"] as const;
type Program = (typeof PROGRAMS)[number];
type Profile = { id: number; login: string; name: string | null; avatar_url: string; html_url: string };
type Verification = { profile: Profile; merged: number };
const tiers = [
  { title: "First Contribution", minimum: 1, detail: "First merged pull request" },
  { title: "Active Contributor", minimum: 5, detail: "5 or more merged pull requests" },
  { title: "Dedicated Contributor", minimum: 10, detail: "10 or more merged pull requests" },
];

function referenceId(userId: number, count: number) {
  return `ASM-${userId}-${count}`;
}

async function verifyGitHub(login: string): Promise<Verification> {
  const profileResponse = await fetch(`https://api.github.com/users/${encodeURIComponent(login)}`, {
    headers: { Accept: "application/vnd.github+json" },
  });
  if (!profileResponse.ok) throw new Error(profileResponse.status === 404 ? "GitHub username not found." : "GitHub profile lookup failed. Please try again later.");
  const profile = (await profileResponse.json()) as Profile;
  const query = `repo:${REPOSITORY} is:pr is:merged author:${profile.login} base:main`;
  const prsResponse = await fetch(`https://api.github.com/search/issues?q=${encodeURIComponent(query)}&per_page=1`, {
    headers: { Accept: "application/vnd.github+json" },
  });
  if (!prsResponse.ok) throw new Error("GitHub contribution lookup is temporarily unavailable. Please try again later.");
  const prs = (await prsResponse.json()) as { total_count?: number; incomplete_results?: boolean };
  if (prs.incomplete_results) {
    throw new Error("GitHub contribution lookup is temporarily unavailable. Please try again later.");
  }
  return { profile, merged: prs.total_count ?? 0 };
}

async function downloadBadge(data: Verification, name: string, program: Program, tier: (typeof tiers)[number]) {
  const { profile, merged } = data;
  const id = referenceId(profile.id, merged);
  const verifyUrl = `${window.location.origin}/recognition/verify?user=${encodeURIComponent(profile.login)}&id=${encodeURIComponent(id)}&count=${merged}`;
  const canvas = document.createElement("canvas");
  canvas.width = 1600;
  canvas.height = 1000;
  const context = canvas.getContext("2d");
  if (!context) throw new Error("PNG generation is not supported in this browser.");
  const gradient = context.createLinearGradient(0, 0, 1600, 1000);
  gradient.addColorStop(0, "#111315");
  gradient.addColorStop(1, "#070809");
  context.fillStyle = gradient;
  context.fillRect(0, 0, 1600, 1000);
  context.strokeStyle = "rgba(234,162,33,.65)";
  context.lineWidth = 3;
  context.strokeRect(42, 42, 1516, 916);
  context.fillStyle = "#eaa221";
  context.fillRect(92, 104, 8, 100);
  context.font = "700 28px Arial";
  context.fillText("ASSEMBLY  /  CONTRIBUTOR RECOGNITION", 132, 145);
  context.fillStyle = "#f5f2eb";
  context.font = "700 78px Arial";
  context.fillText(tier.title, 132, 330);
  context.fillStyle = "#b8b6b0";
  context.font = "32px Arial";
  context.fillText("Recognising meaningful contributions to open source.", 132, 395);
  try {
    const avatar = new Image();
    avatar.crossOrigin = "anonymous";
    avatar.src = profile.avatar_url;
    await new Promise<void>((resolve, reject) => {
      avatar.onload = () => resolve();
      avatar.onerror = () => reject(new Error("Avatar unavailable"));
    });
    context.save();
    context.beginPath();
    context.arc(1370, 350, 105, 0, Math.PI * 2);
    context.clip();
    context.drawImage(avatar, 1265, 245, 210, 210);
    context.restore();
    context.strokeStyle = "#eaa221";
    context.lineWidth = 6;
    context.beginPath();
    context.arc(1370, 350, 108, 0, Math.PI * 2);
    context.stroke();
  } catch {
    // Badge generation remains available if the avatar host blocks cross-origin access.
  }
  context.fillStyle = "#fff";
  context.font = "700 58px Arial";
  context.fillText(name.slice(0, 30), 132, 535);
  context.fillStyle = "#eaa221";
  context.font = "700 30px Arial";
  context.fillText(program.toUpperCase(), 132, 600);
  context.fillStyle = "#b8b6b0";
  context.font = "26px Arial";
  context.fillText(`GitHub @${profile.login}  ·  Account ID ${profile.id}`, 132, 680);
  context.fillText(`${merged} merged pull request${merged === 1 ? "" : "s"}  ·  ${id}`, 132, 730);
  context.fillStyle = "#eaa221";
  context.font = "700 24px Arial";
  context.fillText("VERIFY THIS BADGE", 132, 850);
  context.fillStyle = "#d5d2cb";
  context.font = "18px Arial";
  context.fillText(verifyUrl, 132, 890);
  context.fillStyle = "#777";
  context.font = "18px Arial";
  context.fillText("Program affiliation is self-declared. GitHub ownership is not authenticated.", 132, 925);
  const blob = await new Promise<Blob>((resolve, reject) => canvas.toBlob((value) => value ? resolve(value) : reject(new Error("Could not create PNG.")), "image/png"));
  const url = URL.createObjectURL(blob);
  const anchor = document.createElement("a");
  anchor.href = url;
  anchor.download = `assembly-${tier.title.toLowerCase().replaceAll(" ", "-")}-${profile.login}.png`;
  anchor.click();
  URL.revokeObjectURL(url);
}

export function RecognitionClient() {
  const [login, setLogin] = useState("");
  const [name, setName] = useState("");
  const [program, setProgram] = useState<Program>("Open Source Enthusiast");
  const [result, setResult] = useState<Verification | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState("");
  const [downloadError, setDownloadError] = useState("");
  const availableTiers = useMemo(() => tiers.filter((tier) => (result?.merged ?? 0) >= tier.minimum), [result]);

  async function handleVerify(event: React.FormEvent<HTMLFormElement>) {
    event.preventDefault();
    setLoading(true);
    setError("");
    setResult(null);
    setDownloadError("");
    try {
      const verified = await verifyGitHub(login.trim().replace(/^@/, ""));
      setResult(verified);
      setName(verified.profile.name?.trim() || verified.profile.login);
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "Could not verify this GitHub profile.");
    } finally {
      setLoading(false);
    }
  }

  return (
    <div className="recognition-workspace">
      <form className="recognition-panel" onSubmit={handleVerify}>
        <label htmlFor="recognition-github">GitHub username</label>
        <div className="recognition-input-wrap"><GitBranch size={19} aria-hidden="true" /><input id="recognition-github" value={login} onChange={(event) => setLogin(event.target.value)} placeholder="e.g. octocat" autoComplete="username" required /></div>
        <p className="recognition-help">We check the public GitHub account ID and merged pull requests targeting Assembly&apos;s main branch.</p>
        <button className="recognition-primary" type="submit" disabled={loading || !login.trim()}>{loading ? "Checking GitHub…" : "Check eligibility"}</button>
        {error && <p className="recognition-error" role="alert">{error}</p>}
      </form>

      {result && (
        <section className="recognition-panel recognition-results" aria-live="polite">
          <div className="recognition-profile">
            <img src={result.profile.avatar_url} alt="" width="64" height="64" />
            <div><strong>{result.profile.login}</strong><span>GitHub account ID: {result.profile.id}</span><a href={result.profile.html_url} target="_blank" rel="noreferrer">View GitHub profile <ArrowUpRight size={14} /></a></div>
          </div>
          <div className="recognition-count"><strong>{result.merged}</strong><span>merged PRs into main</span></div>
          {result.merged < 1 ? <p className="recognition-error">No qualifying merged pull requests were found. A contributor badge becomes available after the first merged PR.</p> : (
            <>
              <div className="recognition-field"><label htmlFor="recognition-name">Name displayed on badge</label><input id="recognition-name" value={name} onChange={(event) => setName(event.target.value)} maxLength={48} required /></div>
              <div className="recognition-field"><label htmlFor="recognition-program">Participation category</label><select id="recognition-program" value={program} onChange={(event) => setProgram(event.target.value as Program)}>{PROGRAMS.map((item) => <option key={item} value={item}>{item}</option>)}</select></div>
              <p className="recognition-disclaimer"><ShieldCheck size={16} /> GitHub account and contribution data are checked against public GitHub data. Account ownership and program participation are not authenticated; the selected program is self-declared.</p>
              <h2>Your available achievements</h2>
              <div className="recognition-tier-list">
                {availableTiers.map((tier) => <article className="recognition-tier" key={tier.title}><div><BadgeCheck size={21} /><div><strong>{tier.title}</strong><span>{tier.detail}</span></div></div><button type="button" onClick={() => downloadBadge(result, name.trim() || result.profile.login, program, tier).catch((cause) => setDownloadError(cause instanceof Error ? cause.message : "PNG download failed."))}><ArrowDownToLine size={16} /> Download PNG</button></article>)}
              </div>
              {downloadError && <p className="recognition-error" role="alert">{downloadError}</p>}
            </>
          )}
        </section>
      )}
      <p className="recognition-maintainer-note">Community Builder recognition is reserved for maintainer-approved community contributions and is not self-issued through this page.</p>
    </div>
  );
}
