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

let assemblyLogoPromise: Promise<HTMLImageElement> | null = null;

function loadAssemblyLogo(): Promise<HTMLImageElement> {
  if (!assemblyLogoPromise) {
    assemblyLogoPromise = new Promise<HTMLImageElement>((resolve, reject) => {
      const image = new Image();
      image.onload = () => resolve(image);
      image.onerror = () => {
        assemblyLogoPromise = null;
        reject(new Error("Could not load the Assembly logo for the certificate."));
      };
      image.src = "/assembly-dotted-a.png";
    });
  }

  return assemblyLogoPromise;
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
  const topLeft: [number, number] = [centerX - 74, centerY - 88];
  const tableLeft: [number, number] = [centerX - 36, centerY - 88];
  const tableRight: [number, number] = [centerX + 36, centerY - 88];
  const topRight: [number, number] = [centerX + 74, centerY - 88];
  const left: [number, number] = [centerX - 126, centerY - 12];
  const right: [number, number] = [centerX + 126, centerY - 12];
  const girdleCenter: [number, number] = [centerX, centerY - 12];
  const point: [number, number] = [centerX, centerY + 104];

  // A compact brilliant-cut outline: flat table, sloped crown, and pointed pavilion.
  context.beginPath();
  context.moveTo(...left);
  context.lineTo(...topLeft);
  context.lineTo(...tableLeft);
  context.lineTo(...tableRight);
  context.lineTo(...topRight);
  context.lineTo(...right);
  context.lineTo(...point);
  context.closePath();

  const base = context.createLinearGradient(
    centerX - 126,
    centerY - 88,
    centerX + 126,
    centerY + 104,
  );
  base.addColorStop(0, palette.light);
  base.addColorStop(0.48, palette.mid);
  base.addColorStop(1, palette.dark);
  context.fillStyle = base;
  context.fill();

  // Crown facets catch the light around the central table.
  fillFacet(context, [left, topLeft, girdleCenter], palette.light, palette.mid);
  fillFacet(context, [topLeft, tableLeft, girdleCenter], palette.light, palette.shadow);
  fillFacet(context, [tableLeft, tableRight, girdleCenter], "#e9fbff", palette.mid);
  fillFacet(context, [tableRight, topRight, girdleCenter], palette.mid, palette.shadow);
  fillFacet(context, [topRight, right, girdleCenter], palette.light, palette.dark);

  // Pavilion facets converge cleanly at the culet.
  fillFacet(context, [left, girdleCenter, point], palette.mid, palette.dark);
  fillFacet(context, [girdleCenter, right, point], palette.shadow, palette.dark);
  fillFacet(context, [tableLeft, girdleCenter, point], palette.mid, palette.shadow);
  fillFacet(context, [girdleCenter, tableRight, point], palette.light, palette.dark);

  context.beginPath();
  context.moveTo(...left);
  context.lineTo(...topLeft);
  context.lineTo(...tableLeft);
  context.lineTo(...tableRight);
  context.lineTo(...topRight);
  context.lineTo(...right);
  context.lineTo(...point);
  context.closePath();
  context.strokeStyle = "rgba(255, 255, 255, 0.72)";
  context.lineWidth = 1.8;
  context.stroke();

  context.beginPath();
  context.moveTo(...left);
  context.lineTo(...right);
  context.moveTo(...tableLeft);
  context.lineTo(...point);
  context.moveTo(...tableRight);
  context.lineTo(...point);
  context.moveTo(...topLeft);
  context.lineTo(...girdleCenter);
  context.moveTo(...topRight);
  context.lineTo(...girdleCenter);
  context.strokeStyle = "rgba(255, 255, 255, 0.42)";
  context.lineWidth = 1.25;
  context.stroke();
}

function drawCertificateEmblem(
  context: CanvasRenderingContext2D,
  tier: ContributorRecognitionTier,
) {
  if (tier.id === "diamond") {
    context.save();
    context.translate(600, 368);
    context.scale(0.92, 0.92);
    context.translate(-600, -315);
    drawDiamondGem(context, 600, 315, tier);
    context.restore();
  } else {
    context.save();
    context.translate(600, 370);
    context.scale(1.2, 1.15);
    context.translate(-600, -315);
    drawFivePointStar(context, 600, 315, tier);
    context.restore();
  }
}

async function renderBadge(
  data: Verification,
  name: string,
  tier: ContributorRecognitionTier,
): Promise<BadgeRender> {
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
  canvas.height = 1470;
  const context = canvas.getContext("2d");
  if (!context) throw new Error("PNG generation is not supported in this browser.");
  const assemblyLogo = await loadAssemblyLogo();

  context.save();
  roundedRect(context, 0, 0, canvas.width, canvas.height, 42);
  context.fillStyle = "#ffffff";
  context.fill();
  context.clip();

  // Pale-blue recognition header and clean white details area.
  context.fillStyle = "#eaf2fb";
  context.fillRect(0, 0, canvas.width, 770);

  // Match the larger dotted A and serif wordmark proportions in the reference.
  context.drawImage(assemblyLogo, 42, 38, 88, 88);
  context.fillStyle = "#101820";
  context.textAlign = "left";
  context.font = "700 44px Georgia, serif";
  context.fillText("SSEMBLY", 145, 96);
  context.font = "700 16px Arial, sans-serif";
  context.fillText("Let intelligence challenge itself", 148, 126);

  context.textAlign = "right";
  context.font = "700 16px Arial, sans-serif";
  context.fillText("For the Devs, By the Devs", 1150, 76);

  context.textAlign = "center";
  context.fillStyle = "#111827";
  context.font = "700 25px Arial, sans-serif";
  context.fillText("A NOTE OF RECOGNITION", 600, 215);

  drawCertificateEmblem(context, tier);

  context.fillStyle = "#111111";
  context.font = "800 46px Arial, sans-serif";
  context.fillText("CONTRIBUTOR", 600, 600);

  context.fillStyle = "#252a31";
  context.font = "italic 22px Arial, sans-serif";
  context.fillText(
    "For making Assembly better through meaningful, merged contributions",
    600,
    650,
    1080,
  );

  // Contributor and verification details mirror the supplied certificate fields.
  context.textAlign = "left";
  context.fillStyle = "#111111";
  context.font = "700 23px Arial, sans-serif";
  context.fillText("GitHub: " + profile.login, 52, 842);
  context.fillText(
    "Issued: " + new Intl.DateTimeFormat("en", { dateStyle: "medium" }).format(new Date()),
    52,
    882,
  );
  context.fillText("No. of PR(s) Merged: " + merged, 52, 922);
  context.fillText("Repo: anubhab7105/Assembly", 52, 962);

  const qrSize = 116;
  const qrX = 1020;
  const qrY = 852;
  context.textAlign = "center";
  context.fillStyle = "#111111";
  context.font = "700 17px Arial, sans-serif";
  context.fillText("SCAN TO VERIFY", qrX + qrSize / 2, 835);
  drawRecognitionQr(context, verifyUrl.toString(), qrX, qrY, qrSize);
  context.strokeStyle = "#111111";
  context.lineWidth = 2;
  context.strokeRect(qrX, qrY, qrSize, qrSize);

  context.textAlign = "center";
  context.fillStyle = "#111111";
  context.font = "700 25px Arial, sans-serif";
  context.fillText("This recognition is presented to", 600, 1112);

  const displayName = name.trim().slice(0, 48);
  const nameFontFamily =
    getComputedStyle(document.documentElement).getPropertyValue("--font-dancing-script").trim() ||
    '"Dancing Script", cursive';
  let nameFontSize = 94;
  const nameFontWeight = 500;
  if (document.fonts?.load) {
    try {
      await document.fonts.load(`${nameFontWeight} ${nameFontSize}px ${nameFontFamily}`, displayName);
    } catch {
      // Keep the cursive fallback available if the browser cannot load web fonts.
    }
  }

  context.fillStyle = "#080808";
  context.textAlign = "center";
  context.font = `${nameFontWeight} ${nameFontSize}px ${nameFontFamily}`;
  while (context.measureText(displayName).width > 1080 && nameFontSize > 38) {
    nameFontSize -= 1;
    context.font = `${nameFontWeight} ${nameFontSize}px ${nameFontFamily}`;
  }
  context.fillText(displayName, 600, 1220, 1080);

  const palette = certificatePalette(tier);
  context.fillStyle = palette.mid;
  context.font = "700 25px Arial, sans-serif";
  context.fillText(tier.name.toUpperCase() + " CONTRIBUTOR", 600, 1272);

  // The reference uses a substantial tier-coloured sweep over a solid black footer.
  context.beginPath();
  context.moveTo(0, 1258);
  context.bezierCurveTo(260, 1318, 470, 1360, 710, 1362);
  context.bezierCurveTo(930, 1364, 1090, 1238, 1200, 1198);
  context.lineTo(1200, 1470);
  context.lineTo(0, 1470);
  context.closePath();
  context.fillStyle = "#050505";
  context.fill();

  context.beginPath();
  context.moveTo(0, 1258);
  context.bezierCurveTo(260, 1318, 470, 1360, 710, 1362);
  context.bezierCurveTo(930, 1364, 1090, 1238, 1200, 1198);
  context.lineTo(1200, 1234);
  context.bezierCurveTo(1090, 1275, 930, 1400, 710, 1400);
  context.bezierCurveTo(470, 1398, 260, 1357, 0, 1298);
  context.closePath();
  context.fillStyle = palette.mid;
  context.fill();

  context.beginPath();
  context.moveTo(430, 1384);
  context.bezierCurveTo(580, 1398, 730, 1406, 900, 1386);
  context.strokeStyle = "#050505";
  context.lineWidth = 12;
  context.stroke();

  context.restore();

  context.save();
  roundedRect(context, 1, 1, canvas.width - 2, canvas.height - 2, 42);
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
    "Thank you to @Assembly for building an open-source community where contributions matter.",
    "",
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
      const rendered = await renderBadge(refreshed, selectedName, refreshedTier);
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

    // Open the tab synchronously during the click so the browser does not
    // block navigation after the GitHub refresh and badge rendering finish.
    let linkedinWindow: Window | null = null;
    try {
      linkedinWindow = window.open("about:blank", "_blank");
      if (linkedinWindow) linkedinWindow.opener = null;
    } catch {
      // If the browser blocks a new tab, the current tab is used after preparation.
    }

    const shareRequestId = ++sharePreparationRef.current;
    const verificationRequestId = verificationRequestRef.current;
    const selectedAccountId = result.profile.id;
    const selectedLogin = result.profile.login;
    const selectedName = name.trim() || selectedLogin;
    let navigatedToLinkedIn = false;
    setIsPreparingShare(true);
    setShareError("");

    try {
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

      const rendered = await renderBadge(refreshed, selectedName, refreshedTier);
      const blob = await canvasToBlob(rendered.canvas);
      if (
        shareRequestId !== sharePreparationRef.current ||
        verificationRequestId !== verificationRequestRef.current
      ) {
        return;
      }

      const caption = createLinkedInCaption(refreshed, refreshedTier, rendered.verifyUrl);
      const composerUrl = buildLinkedInComposerUrl(caption);

      setDownloadError("");
      downloadBadgeFile(blob, rendered.filename);

      if (linkedinWindow && !linkedinWindow.closed) {
        linkedinWindow.location.href = composerUrl;
      } else {
        window.location.assign(composerUrl);
      }
      navigatedToLinkedIn = true;
    } catch (cause) {
      if (
        shareRequestId === sharePreparationRef.current &&
        verificationRequestId === verificationRequestRef.current
      ) {
        setShareError(cause instanceof Error ? cause.message : "Could not prepare the badge for sharing.");
      }
    } finally {
      if (!navigatedToLinkedIn && linkedinWindow && !linkedinWindow.closed) {
        linkedinWindow.close();
      }
      if (shareRequestId === sharePreparationRef.current) setIsPreparingShare(false);
    }
  }

  async function handleVerify(event: React.FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const requestId = ++verificationRequestRef.current;
    sharePreparationRef.current += 1;
    setIsPreparingShare(false);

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
                  {isPreparingShare ? "Preparing and opening LinkedIn…" : "Share on LinkedIn"}
                </button>
              </div>
              {downloadError && <p className="recognition-error" role="alert">{downloadError}</p>}
              <p className="recognition-share-help">
                Sharing re-checks your latest GitHub contribution count, downloads your badge,
                and opens the LinkedIn post composer with the caption prefilled. Attach the
                downloaded PNG in LinkedIn before publishing; LinkedIn may require selecting
                its @mention suggestions.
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
