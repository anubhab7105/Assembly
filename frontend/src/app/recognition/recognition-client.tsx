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
import { RecognitionNoteButton } from "./recognition-note-button";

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

function certificatePalette(tier: ContributorRecognitionTier) {
  const palettes = {
    diamond: {
      light: "#a8ecff",
      mid: "#38b6ff",
      shadow: "#1688ee",
      dark: "#155bc4",
    },
    gold: {
      light: "#fff1a5",
      mid: "#f4c63f",
      shadow: "#d99a0b",
      dark: "#a96d08",
    },
    bronze: {
      light: "#e7bd7c",
      mid: "#aa6c18",
      shadow: "#8d5017",
      dark: "#68390f",
    },
    silver: {
      light: "#f0f0f0",
      mid: "#b4b4b4",
      shadow: "#92979d",
      dark: "#696e74",
    },
  } satisfies Record<
    ContributorRecognitionTier["id"],
    { light: string; mid: string; shadow: string; dark: string }
  >;

  return palettes[tier.id];
}

function fillFacet(
  context: CanvasRenderingContext2D,
  points: Array<[number, number]>,
  firstColor: string,
  lastColor: string,
) {
  const first = points[0];
  const last = points[points.length - 1];
  const gradient = context.createLinearGradient(first[0], first[1], last[0], last[1]);
  gradient.addColorStop(0, firstColor);
  gradient.addColorStop(1, lastColor);

  context.beginPath();
  context.moveTo(first[0], first[1]);
  for (const [x, y] of points.slice(1)) context.lineTo(x, y);
  context.closePath();
  context.fillStyle = gradient;
  context.fill();
}

function drawDottedAssemblyMark(
  context: CanvasRenderingContext2D,
  x: number,
  y: number,
) {
  const columns = 9;
  const rows = 9;
  const columnGap = 6.2;
  const rowGap = 6.1;
  context.fillStyle = "#111827";

  for (let row = 0; row < rows; row += 1) {
    const halfWidth = (row + 1) * 0.46;
    const left = Math.round((columns - 1) / 2 - halfWidth);
    const right = Math.round((columns - 1) / 2 + halfWidth);

    for (let column = left; column <= right; column += 1) {
      const isEdge = column === left || column === right;
      const isCrossbar = row === 5 && column >= left + 2 && column <= right - 2;
      if (!isEdge && !isCrossbar) continue;

      context.beginPath();
      context.arc(
        x + column * columnGap,
        y + row * rowGap,
        2.15,
        0,
        Math.PI * 2,
      );
      context.fill();
    }
  }
}

function drawFivePointStar(
  context: CanvasRenderingContext2D,
  centerX: number,
  centerY: number,
  tier: ContributorRecognitionTier,
) {
  const palette = certificatePalette(tier);
  const outerRadius = 112;
  const innerRadius = 50;
  const vertices: Array<[number, number]> = [];

  for (let index = 0; index < 10; index += 1) {
    const angle = -Math.PI / 2 + (index * Math.PI) / 5;
    const radius = index % 2 === 0 ? outerRadius : innerRadius;
    vertices.push([
      centerX + Math.cos(angle) * radius,
      centerY + Math.sin(angle) * radius,
    ]);
  }

  context.beginPath();
  vertices.forEach(([x, y], index) => {
    if (index === 0) context.moveTo(x, y);
    else context.lineTo(x, y);
  });
  context.closePath();

  const base = context.createLinearGradient(
    centerX - outerRadius,
    centerY - outerRadius,
    centerX + outerRadius,
    centerY + outerRadius,
  );
  base.addColorStop(0, palette.light);
  base.addColorStop(0.48, palette.mid);
  base.addColorStop(1, palette.dark);
  context.fillStyle = base;
  context.fill();

  for (let index = 0; index < vertices.length; index += 1) {
    const next = (index + 1) % vertices.length;
    const colors = index % 2 === 0
      ? [palette.light, palette.shadow]
      : [palette.mid, palette.dark];
    fillFacet(
      context,
      [[centerX, centerY], vertices[index], vertices[next]],
      colors[0],
      colors[1],
    );
  }

  context.beginPath();
  vertices.forEach(([x, y], index) => {
    if (index === 0) context.moveTo(x, y);
    else context.lineTo(x, y);
  });
  context.closePath();
  context.strokeStyle = "rgba(255, 255, 255, 0.44)";
  context.lineWidth = 1.8;
  context.stroke();
}

function drawDiamondGem(
  context: CanvasRenderingContext2D,
  centerX: number,
  centerY: number,
  tier: ContributorRecognitionTier,
) {
  const palette = certificatePalette(tier);
  const left: [number, number] = [centerX - 132, centerY - 20];
  const topLeft: [number, number] = [centerX - 76, centerY - 88];
  const topInnerLeft: [number, number] = [centerX - 28, centerY - 88];
  const topInnerRight: [number, number] = [centerX + 28, centerY - 88];
  const topRight: [number, number] = [centerX + 76, centerY - 88];
  const right: [number, number] = [centerX + 132, centerY - 20];
  const point: [number, number] = [centerX, centerY + 116];
  const center: [number, number] = [centerX, centerY - 20];

  context.beginPath();
  context.moveTo(...left);
  context.lineTo(...topLeft);
  context.lineTo(...topInnerLeft);
  context.lineTo(...topInnerRight);
  context.lineTo(...topRight);
  context.lineTo(...right);
  context.lineTo(...point);
  context.closePath();

  const base = context.createLinearGradient(centerX - 130, centerY - 80, centerX + 90, centerY + 115);
  base.addColorStop(0, palette.light);
  base.addColorStop(0.52, palette.mid);
  base.addColorStop(1, palette.dark);
  context.fillStyle = base;
  context.fill();

  fillFacet(context, [left, topLeft, center], palette.light, palette.mid);
  fillFacet(context, [topLeft, topInnerLeft, center], "#8fe2ff", palette.shadow);
  fillFacet(context, [topInnerLeft, topInnerRight, center], palette.light, palette.mid);
  fillFacet(context, [topInnerRight, topRight, center], palette.mid, palette.dark);
  fillFacet(context, [topRight, right, center], palette.light, palette.shadow);
  fillFacet(context, [left, center, point], palette.mid, palette.dark);
  fillFacet(context, [center, right, point], palette.shadow, palette.dark);
  fillFacet(context, [topInnerLeft, topInnerRight, point], palette.mid, palette.shadow);

  context.beginPath();
  context.moveTo(...left);
  context.lineTo(...topLeft);
  context.lineTo(...topInnerLeft);
  context.lineTo(...topInnerRight);
  context.lineTo(...topRight);
  context.lineTo(...right);
  context.lineTo(...point);
  context.closePath();
  context.strokeStyle = "rgba(255, 255, 255, 0.62)";
  context.lineWidth = 2;
  context.stroke();

  context.beginPath();
  context.moveTo(...topInnerLeft);
  context.lineTo(...point);
  context.moveTo(...topInnerRight);
  context.lineTo(...point);
  context.moveTo(...left);
  context.lineTo(...right);
  context.strokeStyle = "rgba(255, 255, 255, 0.48)";
  context.lineWidth = 1.6;
  context.stroke();
}

function drawCertificateEmblem(
  context: CanvasRenderingContext2D,
  tier: ContributorRecognitionTier,
) {
  if (tier.id === "diamond") {
    drawDiamondGem(context, 600, 315, tier);
  } else {
    drawFivePointStar(context, 600, 315, tier);
  }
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

  const id = "ASM-" + profile.id + "-" + merged;
  const verifyUrl = new URL("/recognition/verify", window.location.origin);
  verifyUrl.searchParams.set("user", profile.login);
  verifyUrl.searchParams.set("id", id);
  verifyUrl.searchParams.set("count", String(merged));

  // The dimensions follow the portrait proportions of the supplied certificate.
  const canvas = document.createElement("canvas");
  canvas.width = 1200;
  canvas.height = 1389;
  const context = canvas.getContext("2d");
  if (!context) throw new Error("PNG generation is not supported in this browser.");

  context.save();
  roundedRect(context, 0, 0, canvas.width, canvas.height, 36);
  context.fillStyle = "#ffffff";
  context.fill();
  context.clip();

  // Pale-blue recognition header and clean white details area.
  context.fillStyle = "#eaf2fb";
  context.fillRect(0, 0, canvas.width, 760);

  drawDottedAssemblyMark(context, 48, 42);
  context.fillStyle = "#101820";
  context.textAlign = "left";
  context.font = "700 42px Georgia, serif";
  context.fillText("SSEMBLY", 112, 76);
  context.font = "700 16px Arial, sans-serif";
  context.fillText("Let intelligence challenge itself", 114, 101);

  context.textAlign = "right";
  context.font = "700 16px Arial, sans-serif";
  context.fillText("For the Devs, By the Devs", 1150, 76);

  context.textAlign = "center";
  context.fillStyle = "#111827";
  context.font = "700 25px Arial, sans-serif";
  context.fillText("A NOTE OF RECOGNITION", 600, 181);

  drawCertificateEmblem(context, tier);

  context.fillStyle = "#111111";
  context.font = "800 46px Arial, sans-serif";
  context.fillText("CONTRIBUTION", 600, 493);

  context.fillStyle = "#252a31";
  context.font = "italic 22px Arial, sans-serif";
  context.fillText(
    "For making Assembly better through meaningful, merged contributions",
    600,
    538,
    1080,
  );

  // Contributor and verification details mirror the supplied certificate fields.
  context.textAlign = "left";
  context.fillStyle = "#111111";
  context.font = "700 23px Arial, sans-serif";
  context.fillText("GitHub: " + profile.login, 52, 812);
  context.fillText(
    "Issued: " + new Intl.DateTimeFormat("en", { dateStyle: "medium" }).format(new Date()),
    52,
    850,
  );
  context.fillText("No. of PR(s) Merged: " + merged, 52, 888);
  context.fillText("Merged Pull Requests: anubhab7105/Assembly", 52, 926);

  const qrSize = 120;
  const qrX = 1020;
  const qrY = 838;
  context.textAlign = "center";
  context.fillStyle = "#111111";
  context.font = "700 17px Arial, sans-serif";
  context.fillText("SCAN TO VERIFY", qrX + qrSize / 2, 821);
  drawRecognitionQr(context, verifyUrl.toString(), qrX, qrY, qrSize);
  context.strokeStyle = "#111111";
  context.lineWidth = 2;
  context.strokeRect(qrX, qrY, qrSize, qrSize);

  context.textAlign = "center";
  context.fillStyle = "#111111";
  context.font = "700 25px Arial, sans-serif";
  context.fillText("This recognition is presented to", 600, 1040);

  const displayName = name.trim().slice(0, 48);
  let nameFontSize = 76;
  context.fillStyle = "#080808";
  context.textAlign = "center";
  context.font = "italic " + nameFontSize + 'px "Segoe Script", "Brush Script MT", cursive';
  while (context.measureText(displayName).width > 1080 && nameFontSize > 34) {
    nameFontSize -= 1;
    context.font = "italic " + nameFontSize + 'px "Segoe Script", "Brush Script MT", cursive';
  }
  context.fillText(displayName, 600, 1115, 1080);

  const palette = certificatePalette(tier);
  context.fillStyle = palette.mid;
  context.font = "700 25px Arial, sans-serif";
  context.fillText(tier.name.toUpperCase() + " CONTRIBUTOR", 600, 1162);

  // The sweeping black footer and tier-coloured ribbon reproduce the PDF's lower edge.
  context.beginPath();
  context.moveTo(0, 1205);
  context.bezierCurveTo(260, 1260, 470, 1270, 710, 1275);
  context.bezierCurveTo(930, 1280, 1090, 1227, 1200, 1187);
  context.lineTo(1200, 1389);
  context.lineTo(0, 1389);
  context.closePath();
  context.fillStyle = "#050505";
  context.fill();

  context.beginPath();
  context.moveTo(0, 1205);
  context.bezierCurveTo(260, 1260, 470, 1270, 710, 1275);
  context.bezierCurveTo(930, 1280, 1090, 1227, 1200, 1187);
  context.strokeStyle = palette.mid;
  context.lineWidth = 18;
  context.stroke();

  context.beginPath();
  context.moveTo(425, 1310);
  context.bezierCurveTo(570, 1317, 725, 1330, 880, 1316);
  context.strokeStyle = palette.dark;
  context.lineWidth = 7;
  context.stroke();

  context.restore();

  context.save();
  roundedRect(context, 1, 1, canvas.width - 2, canvas.height - 2, 36);
  context.strokeStyle = "#dfe6ee";
  context.lineWidth = 2;
  context.stroke();
  context.restore();

  return {
    canvas,
    filename: "assembly-" + tier.id + "-contributor-" + profile.login + ".png",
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

function downloadBadgeFile(blob: Blob, filename: string) {
  const url = URL.createObjectURL(blob);
  const anchor = document.createElement("a");
  anchor.href = url;
  anchor.download = filename;
  anchor.click();
  window.setTimeout(() => URL.revokeObjectURL(url), 1000);
}

export function createLinkedInCaption(
  data: Verification,
  tier: ContributorRecognitionTier,
  verifyUrl: string,
): string {
  const mergedLabel = data.merged === 1 ? "pull request" : "pull requests";
  return [
    `Proud to share that I’ve earned the ${tier.name} Contributor badge for my work on Assembly, with ${data.merged} merged ${mergedLabel} into main.`,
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

export function buildLinkedInComposerUrl(caption: string): string {
  const composerUrl = new URL("https://www.linkedin.com/feed/");
  composerUrl.searchParams.set("shareActive", "true");
  composerUrl.searchParams.set("text", caption);
  return composerUrl.toString();
}

export function RecognitionClient() {
  const [login, setLogin] = useState("");
  const [name, setName] = useState("");
  const [result, setResult] = useState<Verification | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState("");
  const [downloadError, setDownloadError] = useState("");
  const [isDownloading, setIsDownloading] = useState(false);
  const [shareError, setShareError] = useState("");
  const [sharePayload, setSharePayload] = useState<{
    caption: string;
    composerUrl: string;
  } | null>(null);
  const [isPreparingShare, setIsPreparingShare] = useState(false);

  const currentTier = useMemo(
    () => getContributorRecognitionTier(result?.merged ?? 0),
    [result],
  );

  const verificationRequestRef = useRef(0);
  const sharePreparationRef = useRef(0);

  async function handleDownload() {
    if (!result || !currentTier) return;
    const requestId = verificationRequestRef.current;
    const selectedAccountId = result.profile.id;
    const selectedName = name.trim() || result.profile.login;
    setIsDownloading(true);
    setDownloadError("");
    sharePreparationRef.current += 1;
    setShareError("");
    setSharePayload(null);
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


  async function handleShare() {
    if (!result || !currentTier || isPreparingShare || isDownloading) return;

    const shareRequestId = ++sharePreparationRef.current;
    const verificationRequestId = verificationRequestRef.current;
    const selectedAccountId = result.profile.id;
    const selectedLogin = result.profile.login;
    const selectedName = name.trim() || selectedLogin;
    setIsPreparingShare(true);
    setShareError("");
    setSharePayload(null);

    try {
      // Prepare the badge and caption from a fresh GitHub count before asking
      // the contributor to open LinkedIn in a separate user gesture.
      const refreshed = await verifyGitHub(selectedLogin);
      if (
        shareRequestId !== sharePreparationRef.current ||
        verificationRequestId !== verificationRequestRef.current
      ) {
        return;
      }
      if (refreshed.profile.id !== selectedAccountId) {
        throw new Error("The selected GitHub account changed. Check the profile again before sharing.");
      }

      setResult(refreshed);
      const refreshedTier = getContributorRecognitionTier(refreshed.merged);
      if (!refreshedTier) {
        throw new Error("No qualifying merged pull requests were found. Check again after your next merged contribution.");
      }

      const rendered = renderBadge(refreshed, selectedName, refreshedTier);
      const blob = await canvasToBlob(rendered.canvas);
      if (
        shareRequestId !== sharePreparationRef.current ||
        verificationRequestId !== verificationRequestRef.current
      ) {
        return;
      }

      const caption = createLinkedInCaption(refreshed, refreshedTier, rendered.verifyUrl);
      const composerUrl = buildLinkedInComposerUrl(caption);
      let clipboardError = "";

      try {
        const clipboard = navigator.clipboard;
        if (!clipboard?.writeText) {
          clipboardError = "The badge was refreshed and downloaded, but clipboard access is unavailable. Copy the caption below, then continue to LinkedIn.";
        } else {
          await clipboard.writeText(caption);
        }
      } catch {
        clipboardError = "The badge was refreshed and downloaded, but the caption could not be copied automatically. Copy it from the field below, then continue to LinkedIn.";
      }

      if (
        shareRequestId !== sharePreparationRef.current ||
        verificationRequestId !== verificationRequestRef.current
      ) {
        return;
      }

      setDownloadError("");
      downloadBadgeFile(blob, rendered.filename);
      setResult(refreshed);
      setSharePayload({ caption, composerUrl });
      setShareError(clipboardError);
    } catch (cause) {
      if (
        shareRequestId === sharePreparationRef.current &&
        verificationRequestId === verificationRequestRef.current
      ) {
        setShareError(cause instanceof Error ? cause.message : "Could not prepare the badge for sharing.");
      }
    } finally {
      if (shareRequestId === sharePreparationRef.current) setIsPreparingShare(false);
    }
  }

  function handleContinueToLinkedIn() {
    if (!sharePayload) return;

    // Keep the browser navigation in this explicit click handler so popup
    // blockers can associate it with the contributor's user gesture.
    let linkedinWindow: Window | null = null;
    try {
      linkedinWindow = window.open(sharePayload.composerUrl, "_blank");
      if (linkedinWindow) linkedinWindow.opener = null;
    } catch {
      // Fall back to the current tab only after the contributor chooses Continue.
    }

    if (!linkedinWindow) {
      window.location.assign(sharePayload.composerUrl);
    }
  }

  async function handleVerify(event: React.FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const requestId = ++verificationRequestRef.current;
    sharePreparationRef.current += 1;
    setIsPreparingShare(false);
    setSharePayload(null);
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
      <form className="recognition-lookup" onSubmit={handleVerify}>
        <label htmlFor="recognition-github">Your GitHub username</label>
        <div className="recognition-input-row">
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
          <RecognitionNoteButton />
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
                  onChange={(event) => {
                    setName(event.target.value);
                    setSharePayload(null);
                    setShareError("");
                  }}
                  disabled={isPreparingShare}
                  maxLength={48}
                  required
                />
              </div>
              <div className="recognition-actions">
                <button
                  className="recognition-download"
                  type="button"
                  disabled={isDownloading || isPreparingShare}
                  onClick={() => void handleDownload()}
                >
                  <ArrowDownToLine size={18} aria-hidden="true" />
                  {isDownloading ? "Rechecking current contributions…" : `Download my ${currentTier.name} badge`}
                </button>
                <button
                  className="recognition-share"
                  type="button"
                  disabled={isDownloading || isPreparingShare}
                  onClick={() => void handleShare()}
                >
                  <span className="recognition-linkedin-mark" aria-hidden="true">in</span>
                  {isPreparingShare ? "Refreshing contributions…" : "Prepare badge for LinkedIn"}
                </button>
              </div>
              {downloadError && <p className="recognition-error" role="alert">{downloadError}</p>}
              {sharePayload && (
                <div className="recognition-share-caption-fallback">
                  <label htmlFor="recognition-share-caption">Prepared LinkedIn caption</label>
                  <textarea
                    id="recognition-share-caption"
                    value={sharePayload.caption}
                    readOnly
                    rows={6}
                    onFocus={(event) => event.currentTarget.select()}
                    onClick={(event) => event.currentTarget.select()}
                  />
                  <button
                    className="recognition-share"
                    type="button"
                    onClick={handleContinueToLinkedIn}
                  >
                    Continue to LinkedIn <ArrowUpRight size={16} aria-hidden="true" />
                  </button>
                </div>
              )}
              <p className="recognition-share-help">
                Sharing re-checks your latest GitHub contribution count before preparing the badge.
                The PNG is downloaded and the caption is copied when clipboard access allows it;
                otherwise, copy it from the selectable field above. Choose Continue to LinkedIn
                when you are ready, then attach the PNG and select LinkedIn&apos;s @mention suggestions.
              </p>
            </div>
          )}
          {shareError && <p className="recognition-error" role="alert">{shareError}</p>}

          <p className="recognition-disclaimer">
            <ShieldCheck size={16} aria-hidden="true" />
            Recognition is based on public GitHub profile and merged PR data. It does not authenticate account ownership.
          </p>
        </section>
      )}
    </div>
  );
}
