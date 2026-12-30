"use client";

import { useMemo, useRef, useState } from "react";
import {
  ArrowDownToLine,
  ArrowUpRight,
  BadgeCheck,
  GitBranch,
  ShieldCheck,
} from "lucide-react";
import {
  getContributorRecognitionTier,
  type ContributorRecognitionTier,
} from "@/lib/contributor-recognition";
import { drawRecognitionQr } from "@/lib/recognition-qr";

const REPOSITORY = "anubhab7105/Assembly";

type Profile = {
  id: number;
  login: string;
  name: string | null;
  avatar_url: string;
  html_url: string;
};

type Verification = {
  profile: Profile;
  merged: number;
};

type BadgeRender = {
  canvas: HTMLCanvasElement;
  filename: string;
  verifyUrl: string;
};

async function verifyGitHub(login: string): Promise<Verification> {
  const profileResponse = await fetch(
    `https://api.github.com/users/${encodeURIComponent(login)}`,
    { headers: { Accept: "application/vnd.github+json" } },
  );
  if (!profileResponse.ok) {
    throw new Error(
      profileResponse.status === 404
        ? "GitHub username not found."
        : "GitHub profile lookup failed. Please try again later.",
    );
  }

  const profile = (await profileResponse.json()) as Profile;
  const query = `repo:${REPOSITORY} is:pr is:merged author:${profile.login} base:main`;
  const prsResponse = await fetch(
    `https://api.github.com/search/issues?q=${encodeURIComponent(query)}&per_page=1`,
    { headers: { Accept: "application/vnd.github+json" } },
  );
  if (!prsResponse.ok) {
    throw new Error("GitHub contribution lookup is temporarily unavailable. Please try again later.");
  }

  const prs = (await prsResponse.json()) as {
    total_count?: number;
    incomplete_results?: boolean;
  };
  if (prs.incomplete_results) {
    throw new Error("GitHub contribution lookup is temporarily unavailable. Please try again later.");
  }

  return { profile, merged: prs.total_count ?? 0 };
}

function roundedRect(
  context: CanvasRenderingContext2D,
  x: number,
  y: number,
  width: number,
  height: number,
  radius: number,
) {
  context.beginPath();
  context.moveTo(x + radius, y);
  context.lineTo(x + width - radius, y);
  context.quadraticCurveTo(x + width, y, x + width, y + radius);
  context.lineTo(x + width, y + height - radius);
  context.quadraticCurveTo(x + width, y + height, x + width - radius, y + height);
  context.lineTo(x + radius, y + height);
  context.quadraticCurveTo(x, y + height, x, y + height - radius);
  context.lineTo(x, y + radius);
  context.quadraticCurveTo(x, y, x + radius, y);
  context.closePath();
}

function drawStar(
  context: CanvasRenderingContext2D,
  x: number,
  y: number,
  outerRadius: number,
  innerRadius: number,
  points = 8,
) {
  context.beginPath();
  for (let i = 0; i < points * 2; i += 1) {
    const angle = -Math.PI / 2 + (i * Math.PI) / points;
    const radius = i % 2 === 0 ? outerRadius : innerRadius;
    const px = x + Math.cos(angle) * radius;
    const py = y + Math.sin(angle) * radius;
    if (i === 0) context.moveTo(px, py);
    else context.lineTo(px, py);
  }
  context.closePath();
}

function drawMedallion(
  context: CanvasRenderingContext2D,
  tier: ContributorRecognitionTier,
) {
  const centerX = 1370;
  const centerY = 505;
  const accent = tier.color;

  context.save();
  const glow = context.createRadialGradient(centerX, centerY, 30, centerX, centerY, 310);
  glow.addColorStop(0, tier.softColor);
  glow.addColorStop(1, "rgba(8, 17, 29, 0)");
  context.fillStyle = glow;
  context.fillRect(1030, 165, 680, 680);

  context.strokeStyle = `${accent}66`;
  context.lineWidth = 2;
  context.beginPath();
  context.arc(centerX, centerY, 236, 0, Math.PI * 2);
  context.stroke();
  context.beginPath();
  context.arc(centerX, centerY, 214, 0, Math.PI * 2);
  context.stroke();

  context.setLineDash([4, 13]);
  context.strokeStyle = `${accent}9c`;
  context.beginPath();
  context.arc(centerX, centerY, 254, 0, Math.PI * 2);
  context.stroke();
  context.setLineDash([]);

  const medal = context.createRadialGradient(centerX - 60, centerY - 90, 20, centerX, centerY, 205);
  medal.addColorStop(0, "#23364a");
  medal.addColorStop(1, "#0b1522");
  context.fillStyle = medal;
  context.beginPath();
  context.arc(centerX, centerY, 190, 0, Math.PI * 2);
  context.fill();
  context.strokeStyle = accent;
  context.lineWidth = 8;
  context.stroke();

  context.strokeStyle = `${accent}8c`;
  context.lineWidth = 2;
  context.beginPath();
  context.arc(centerX, centerY, 168, 0, Math.PI * 2);
  context.stroke();

  if (tier.id === "diamond") {
    const gem = [
      [centerX, centerY - 102],
      [centerX + 106, centerY - 24],
      [centerX + 58, centerY + 92],
      [centerX - 58, centerY + 92],
      [centerX - 106, centerY - 24],
    ];
    context.beginPath();
    gem.forEach(([x, y], index) => {
      if (index === 0) context.moveTo(x, y);
      else context.lineTo(x, y);
    });
    context.closePath();
    context.fillStyle = `${accent}2e`;
    context.fill();
    context.strokeStyle = accent;
    context.lineWidth = 6;
    context.stroke();
    context.beginPath();
    context.moveTo(centerX, centerY - 102);
    context.lineTo(centerX, centerY + 92);
    context.moveTo(centerX - 106, centerY - 24);
    context.lineTo(centerX + 106, centerY - 24);
    context.moveTo(centerX - 58, centerY + 92);
    context.lineTo(centerX, centerY - 24);
    context.lineTo(centerX + 58, centerY + 92);
    context.strokeStyle = `${accent}a8`;
    context.lineWidth = 3;
    context.stroke();
  } else {
    drawStar(context, centerX, centerY - 6, 112, 49, 8);
    context.fillStyle = `${accent}2e`;
    context.fill();
    context.strokeStyle = accent;
    context.lineWidth = 7;
    context.stroke();
    drawStar(context, centerX, centerY - 6, 70, 34, 8);
    context.fillStyle = accent;
    context.fill();
  }

  context.fillStyle = "#f7f8fb";
  context.textAlign = "center";
  context.font = "700 23px Arial";
  context.fillText(tier.name.toUpperCase(), centerX, centerY + 145);
  context.restore();
}

function renderBadge(
  data: Verification,
  name: string,
  tier: ContributorRecognitionTier,
): BadgeRender {
  const { profile, merged } = data;
  const currentTier = getContributorRecognitionTier(merged);
  if (!currentTier || currentTier.id !== tier.id) {
    throw new Error("The contribution total changed. Check GitHub again before downloading.");
  }

  const id = `ASM-${profile.id}-${merged}`;
  const verifyUrl = new URL("/recognition/verify", window.location.origin);
  verifyUrl.searchParams.set("user", profile.login);
  verifyUrl.searchParams.set("id", id);
  verifyUrl.searchParams.set("count", String(merged));

  const canvas = document.createElement("canvas");
  canvas.width = 1800;
  canvas.height = 1200;
  const context = canvas.getContext("2d");
  if (!context) throw new Error("PNG generation is not supported in this browser.");

  const background = context.createLinearGradient(0, 0, 1800, 1200);
  background.addColorStop(0, "#0b1625");
  background.addColorStop(0.55, "#101c2c");
  background.addColorStop(1, "#070d17");
  context.fillStyle = background;
  context.fillRect(0, 0, 1800, 1200);

  const ambient = context.createRadialGradient(1420, 410, 10, 1420, 410, 650);
  ambient.addColorStop(0, tier.softColor);
  ambient.addColorStop(1, "rgba(10, 20, 34, 0)");
  context.fillStyle = ambient;
  context.fillRect(0, 0, 1800, 1200);

  // Subtle diagonal geometry gives the canvas a designed, editorial texture.
  context.strokeStyle = "rgba(214, 227, 244, 0.045)";
  context.lineWidth = 1;
  for (let i = -1200; i < 2400; i += 90) {
    context.beginPath();
    context.moveTo(i, 0);
    context.lineTo(i + 1200, 1200);
    context.stroke();
  }

  roundedRect(context, 48, 48, 1704, 1104, 34);
  context.fillStyle = "rgba(5, 12, 21, 0.55)";
  context.fill();
  context.strokeStyle = `${tier.color}9c`;
  context.lineWidth = 3;
  context.stroke();

  roundedRect(context, 70, 70, 1660, 1060, 24);
  context.strokeStyle = "rgba(230, 239, 248, 0.16)";
  context.lineWidth = 1;
  context.stroke();

  context.fillStyle = tier.color;
  context.fillRect(100, 104, 9, 76);
  context.fillStyle = "#f7f8fb";
  context.textAlign = "left";
  context.font = "700 34px Arial";
  context.fillText("ASSEMBLY", 136, 144);
  context.fillStyle = "rgba(225, 234, 245, 0.57)";
  context.font = "600 15px Arial";
  context.fillText("OPEN-SOURCE CONTRIBUTOR SERIES", 138, 174);

  context.textAlign = "right";
  context.fillStyle = "rgba(225, 234, 245, 0.64)";
  context.font = "600 17px Arial";
  context.fillText("BUILT TOGETHER  /  RECOGNISED TOGETHER", 1660, 148);

  context.textAlign = "left";
  context.fillStyle = tier.color;
  context.font = "700 20px Arial";
  context.fillText("A NOTE OF RECOGNITION", 150, 300);
  context.fillStyle = "#f7f8fb";
  context.font = "700 83px Arial";
  context.fillText("CONTRIBUTION", 145, 405);
  context.fillStyle = "rgba(230, 239, 248, 0.68)";
  context.font = "27px Arial";
  context.fillText("This recognition is presented to", 152, 475);

  const displayName = name.trim().slice(0, 48);
  const maxNameWidth = 960; // Keeps the name clear of the medallion on the right.
  let nameFontSize = 67;
  context.fillStyle = "#ffffff";
  context.font = `700 ${nameFontSize}px Arial`;
  while (context.measureText(displayName).width > maxNameWidth && nameFontSize > 20) {
    nameFontSize = Math.max(20, nameFontSize - 1);
    context.font = `700 ${nameFontSize}px Arial`;
  }
  context.fillText(displayName, 150, 585, maxNameWidth);
  context.fillStyle = tier.color;
  context.font = "700 29px Arial";
  context.fillText(`${tier.name.toUpperCase()} CONTRIBUTOR`, 154, 650);
  context.fillStyle = "rgba(230, 239, 248, 0.68)";
  context.font = "24px Arial";
  context.fillText("For making Assembly better through meaningful, merged contributions.", 154, 704);

  drawMedallion(context, tier);

  context.fillStyle = "rgba(229, 238, 247, 0.12)";
  context.fillRect(150, 770, 820, 1);

  context.fillStyle = tier.color;
  context.font = "700 104px Arial";
  context.fillText(String(merged), 150, 908);
  context.fillStyle = "#f2f5fa";
  context.font = "700 20px Arial";
  context.fillText("MERGED PULL REQUESTS", 330, 867);
  context.fillStyle = "rgba(225, 234, 245, 0.64)";
  context.font = "24px Arial";
  context.fillText("into anubhab7105/Assembly · main", 330, 904);

  context.fillStyle = "#f2f5fa";
  context.font = "700 22px Arial";
  context.fillText(`GitHub  @${profile.login}`, 154, 990);
  context.fillStyle = "rgba(225, 234, 245, 0.56)";
  context.font = "19px Arial";
  context.fillText(`Account ID  ${profile.id}     ·     Reference  ${id}`, 154, 1030);
  context.fillText(
    `Issued ${new Intl.DateTimeFormat("en", { dateStyle: "medium" }).format(new Date())}`,
    154,
    1070,
  );

  context.textAlign = "center";
  context.fillStyle = tier.color;
  context.font = "700 17px Arial";
  context.fillText("SCAN TO VERIFY", 1573, 865);
  drawRecognitionQr(context, verifyUrl.toString(), 1478, 885, 190);

  context.textAlign = "left";
  context.fillStyle = "rgba(225, 234, 245, 0.45)";
  context.font = "16px Arial";
  context.fillText(
    "Public GitHub data check · Account ownership is not authenticated",
    154,
    1110,
  );
  context.fillStyle = tier.color;
  context.fillRect(154, 1128, 118, 4);

  return {
    canvas,
    filename: `assembly-${tier.id}-contributor-${profile.login}.png`,
    verifyUrl: verifyUrl.toString(),
  };
}




async function canvasToBlob(canvas: HTMLCanvasElement): Promise<Blob> {
  return new Promise<Blob>((resolve, reject) => {
    canvas.toBlob(
      (value) => value ? resolve(value) : reject(new Error("Could not create PNG.")),
      "image/png",
    );
  });
}

function dataUrlToBlob(dataUrl: string): Blob {
  const [metadata, encoded] = dataUrl.split(",");
  if (!metadata || !encoded) throw new Error("Could not prepare the badge image for sharing.");
  const mimeType = metadata.match(/^data:(.*?);base64$/)?.[1] ?? "image/png";
  const binary = window.atob(encoded);
  const bytes = new Uint8Array(binary.length);
  for (let index = 0; index < binary.length; index += 1) {
    bytes[index] = binary.charCodeAt(index);
  }
  return new Blob([bytes], { type: mimeType });
}

function downloadBadgeFile(blob: Blob, filename: string) {
  const url = URL.createObjectURL(blob);
  const anchor = document.createElement("a");
  anchor.href = url;
  anchor.download = filename;
  anchor.click();
  window.setTimeout(() => URL.revokeObjectURL(url), 1000);
}

function createLinkedInCaption(
  data: Verification,
  tier: ContributorRecognitionTier,
  verifyUrl: string,
): string {
  return [
    `Proud to share that I’ve earned the ${tier.name} Contributor badge for my work on Assembly, with ${data.merged} merged pull requests into main.`,
    "",
    "Thank you to @Anubhab Das, the creator of Assembly, and @Assembly for building an open-source community where contributions matter.",
    "",
    "Anubhab Das: https://www.linkedin.com/in/anubhab7105/",
    "Assembly: https://www.linkedin.com/company/getassembly/",
    "",
    `Verify my badge: ${verifyUrl}`,
    "",
    "#OpenSource #Assembly #OpenSourceContributors",
  ].join("\n");
}

function continueWithLinkedIn(
  blob: Blob,
  filename: string,
  verifyUrl: string,
  caption: string,
  setShareError: (message: string) => void,
) {
  downloadBadgeFile(blob, filename);
  const shareUrl = new URL("https://www.linkedin.com/sharing/share-offsite/");
  shareUrl.searchParams.set("url", verifyUrl);

  const openLinkedIn = () => window.location.assign(shareUrl.toString());
  if (navigator.clipboard?.writeText) {
    void navigator.clipboard.writeText(caption).then(openLinkedIn).catch(() => {
      setShareError("The badge was downloaded, but the caption could not be copied automatically. Paste the prepared caption into LinkedIn before posting.");
      openLinkedIn();
    });
  } else {
    setShareError("The badge was downloaded. This browser cannot copy the caption automatically; add the caption manually in LinkedIn.");
    openLinkedIn();
  }
}

export function RecognitionClient() {
  const [login, setLogin] = useState("");
  const [name, setName] = useState("");
  const [result, setResult] = useState<Verification | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState("");
  const [downloadError, setDownloadError] = useState("");
  const [isDownloading, setIsDownloading] = useState(false);
  const [isSharing, setIsSharing] = useState(false);
  const [shareError, setShareError] = useState("");

  const currentTier = useMemo(
    () => getContributorRecognitionTier(result?.merged ?? 0),
    [result],
  );

  const verificationRequestRef = useRef(0);

  async function handleDownload() {
    if (!result || !currentTier) return;
    const requestId = verificationRequestRef.current;
    const selectedAccountId = result.profile.id;
    const selectedName = name.trim() || result.profile.login;
    setIsDownloading(true);
    setDownloadError("");
    try {
      const refreshed = await verifyGitHub(result.profile.login);
      // A newer username lookup takes precedence over this background refresh.
      if (requestId !== verificationRequestRef.current) return;
      if (refreshed.profile.id !== selectedAccountId) {
        throw new Error("The selected GitHub account changed. Check the profile again before downloading.");
      }
      setResult(refreshed);
      const refreshedTier = getContributorRecognitionTier(refreshed.merged);
      if (!refreshedTier) {
        throw new Error("No qualifying merged pull requests were found. Check again after your next merged contribution.");
      }
      const rendered = renderBadge(refreshed, selectedName, refreshedTier);
      const blob = await canvasToBlob(rendered.canvas);
      if (requestId !== verificationRequestRef.current) return;
      downloadBadgeFile(blob, rendered.filename);
    } catch (cause) {
      if (requestId === verificationRequestRef.current) {
        setDownloadError(cause instanceof Error ? cause.message : "PNG download failed.");
      }
    } finally {
      setIsDownloading(false);
    }
  }


  function handleShare() {
    if (!result || !currentTier) return;
    setShareError("");

    let rendered: BadgeRender;
    let blob: Blob;
    try {
      // Render synchronously so the native share call still runs within the button's user gesture.
      rendered = renderBadge(result, name.trim() || result.profile.login, currentTier);
      blob = dataUrlToBlob(rendered.canvas.toDataURL("image/png"));
    } catch (cause) {
      setShareError(cause instanceof Error ? cause.message : "Could not prepare the badge for sharing.");
      return;
    }

    const caption = createLinkedInCaption(result, currentTier, rendered.verifyUrl);
    const file = new File([blob], rendered.filename, { type: "image/png" });
    const shareData: ShareData = {
      files: [file],
      title: `My ${currentTier.name} Assembly contributor badge`,
      text: caption,
    };

    if (
      typeof navigator.share === "function" &&
      typeof navigator.canShare === "function" &&
      navigator.canShare({ files: [file] })
    ) {
      setIsSharing(true);
      try {
        void navigator.share(shareData).then(() => {
          setIsSharing(false);
        }).catch((cause: unknown) => {
          setIsSharing(false);
          if (cause instanceof Error && cause.name === "AbortError") return;
          continueWithLinkedIn(blob, rendered.filename, rendered.verifyUrl, caption, setShareError);
        });
      } catch (cause) {
        setIsSharing(false);
        if (!(cause instanceof Error && cause.name === "AbortError")) {
          continueWithLinkedIn(blob, rendered.filename, rendered.verifyUrl, caption, setShareError);
        }
      }
      return;
    }

    continueWithLinkedIn(blob, rendered.filename, rendered.verifyUrl, caption, setShareError);
  }

  async function handleVerify(event: React.FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const requestId = ++verificationRequestRef.current;
    setLoading(true);
    setError("");
    setResult(null);
    setDownloadError("");
    setShareError("");
    try {
      const verified = await verifyGitHub(login.trim().replace(/^@/, ""));
      if (requestId !== verificationRequestRef.current) return;
      setResult(verified);
      setName(verified.profile.name?.trim() || verified.profile.login);
    } catch (cause) {
      if (requestId === verificationRequestRef.current) {
        setError(cause instanceof Error ? cause.message : "Could not verify this GitHub profile.");
      }
    } finally {
      if (requestId === verificationRequestRef.current) setLoading(false);
    }
  }

  return (
    <div className="recognition-workspace">
      <form className="recognition-panel recognition-lookup" onSubmit={handleVerify}>
        <div className="recognition-field-heading">
          <span>01 / FIND YOUR CONTRIBUTIONS</span>
          <ShieldCheck size={19} aria-hidden="true" />
        </div>
        <label htmlFor="recognition-github">Your GitHub username</label>
        <div className="recognition-input-wrap">
          <GitBranch size={19} aria-hidden="true" />
          <input
            id="recognition-github"
            value={login}
            onChange={(event) => setLogin(event.target.value)}
            placeholder="e.g. octocat"
            autoComplete="username"
            required
          />
        </div>
        <p className="recognition-help">
          We check public GitHub data for merged pull requests targeting Assembly&apos;s main branch.
        </p>
        <button className="recognition-primary" type="submit" disabled={loading || !login.trim()}>
          {loading ? "Checking GitHub…" : "Check my contributions"}
          <ArrowUpRight size={17} aria-hidden="true" />
        </button>
        {error && <p className="recognition-error" role="alert">{error}</p>}
      </form>

      {result && (
        <section className="recognition-panel recognition-results" aria-live="polite">
          <div className="recognition-results-heading">
            <div className="recognition-profile">
              <img src={result.profile.avatar_url} alt="" width="58" height="58" />
              <div>
                <strong>{result.profile.login}</strong>
                <span>GitHub account ID · {result.profile.id}</span>
                <a href={result.profile.html_url} target="_blank" rel="noreferrer">
                  View GitHub profile <ArrowUpRight size={14} />
                </a>
              </div>
            </div>
            <div className="recognition-count">
              <strong>{result.merged}</strong>
              <span>merged PRs</span>
            </div>
          </div>

          {result.merged < 1 || !currentTier ? (
            <div className="recognition-no-tier">
              <span className="recognition-no-tier-mark">01</span>
              <div>
                <strong>Your first contribution starts it all.</strong>
                <p>No merged pull requests were found for this account yet. Your Bronze recognition becomes available with your first merged PR.</p>
              </div>
            </div>
          ) : (
            <div className={`recognition-current-badge recognition-tier-${currentTier.id}`}>
              <div className="recognition-current-badge-top">
                <div>
                  <span className="recognition-kicker">02 / YOUR CURRENT RECOGNITION</span>
                  <h2>{currentTier.name}<span> contributor</span></h2>
                  <p>{currentTier.description}</p>
                </div>
                <div className="recognition-tier-stamp" aria-label={`${currentTier.name} tier`}>
                  <BadgeCheck size={32} aria-hidden="true" />
                  <span>{currentTier.name}</span>
                </div>
              </div>
              <div className="recognition-tier-range">
                <span>{currentTier.range}</span>
                <span>{result.merged} currently verified</span>
              </div>
              <div className="recognition-field recognition-name-field">
                <label htmlFor="recognition-name">Name displayed on your certificate</label>
                <input
                  id="recognition-name"
                  value={name}
                  onChange={(event) => setName(event.target.value)}
                  maxLength={48}
                  required
                />
              </div>
              <div className="recognition-actions">
                <button
                  className="recognition-download"
                  type="button"
                  disabled={isDownloading || isSharing}
                  onClick={() => void handleDownload()}
                >
                  <ArrowDownToLine size={18} aria-hidden="true" />
                  {isDownloading ? "Rechecking current contributions…" : `Download my ${currentTier.name} badge`}
                </button>
                <button
                  className="recognition-share"
                  type="button"
                  disabled={isDownloading || isSharing}
                  onClick={handleShare}
                >
                  <span className="recognition-linkedin-mark" aria-hidden="true">in</span>
                  {isSharing ? "Opening share options…" : "Share badge on LinkedIn"}
                </button>
              </div>
              {downloadError && <p className="recognition-error" role="alert">{downloadError}</p>}
              {shareError && <p className="recognition-error" role="alert">{shareError}</p>}
              <p className="recognition-share-help">
                On supported devices, the share sheet sends the badge image and caption together.
                If file sharing is unavailable, the PNG is downloaded and the caption is copied where clipboard access is allowed.
                Re-enter each @name in LinkedIn and select its suggestion to create a clickable mention.
              </p>
            </div>
          )}

          <p className="recognition-disclaimer">
            <ShieldCheck size={16} aria-hidden="true" />
            Recognition is based on public GitHub profile and merged PR data. It does not authenticate account ownership.
          </p>
        </section>
      )}
    </div>
  );
}
