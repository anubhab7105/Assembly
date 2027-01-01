"use client";

import NextImage from "next/image";
import { useEffect, useMemo, useRef, useState } from "react";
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
import { createRecognitionQrMatrix } from "@/lib/recognition-qr";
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

async function lookupGitHubProfile(login: string): Promise<Profile> {
  const profileResponse = await fetch(
    `https://api.github.com/users/${encodeURIComponent(login)}`,
    { headers: { Accept: "application/vnd.github+json" } },
  );
  if (profileResponse.ok) {
    return (await profileResponse.json()) as Profile;
  }

  if (profileResponse.status === 404) {
    throw new Error("GitHub username not found.");
  }

  // When the unauthenticated core quota (60/hr) is exhausted, fall back to the
  // separate user search endpoint so lookup still returns the account ID and login.
  if (profileResponse.status === 403 || profileResponse.status === 429) {
    const searchResponse = await fetch(
      `https://api.github.com/search/users?q=${encodeURIComponent(`user:${login}`)}&per_page=1`,
      { headers: { Accept: "application/vnd.github+json" } },
    );
    if (searchResponse.ok) {
      const searchResult = (await searchResponse.json()) as {
        incomplete_results?: boolean;
        items?: Array<{
          id: number;
          login: string;
          avatar_url: string;
          html_url: string;
        }>;
      };
      const match = searchResult.items?.find(
        (item) => item.login.toLowerCase() === login.toLowerCase(),
      );
      if (match) {
        return {
          id: match.id,
          login: match.login,
          name: null,
          avatar_url: match.avatar_url,
          html_url: match.html_url,
        };
      }
      if (searchResult.incomplete_results) {
        throw new Error(
          "GitHub username lookup is temporarily unavailable. Please try again later.",
        );
      }
      throw new Error("GitHub username not found.");
    }
    if (searchResponse.status === 403 || searchResponse.status === 429) {
      throw new Error("GitHub API rate limit reached. Please wait a few minutes and try again.");
    }
  }

  throw new Error("GitHub profile lookup failed. Please try again later.");
}

async function verifyGitHub(login: string): Promise<Verification> {
  const profile = await lookupGitHubProfile(login);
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
      light: "#9fe5ff",
      mid: "#39a5ff",
      shadow: "#1d77ef",
      dark: "#1352c4",
      label: "#4c8de6",
      wave: "#2aa7f7",
    },
    gold: {
      light: "#fff1a0",
      mid: "#f0bd34",
      shadow: "#c98910",
      dark: "#8e5904",
      label: "#dfb247",
      wave: "#f0be35",
    },
    bronze: {
      light: "#f0c7a4",
      mid: "#b37346",
      shadow: "#8a4e28",
      dark: "#562d13",
      label: "#b06d38",
      wave: "#a66920",
    },
    silver: {
      light: "#f3f4f6",
      mid: "#a6abb3",
      shadow: "#747a82",
      dark: "#484d54",
      label: "#9ea4ad",
      wave: "#a8adb5",
    },
  } satisfies Record<
    ContributorRecognitionTier["id"],
    {
      light: string;
      mid: string;
      shadow: string;
      dark: string;
      label: string;
      wave: string;
    }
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
  const yTop = centerY - 88;
  const yGirdle = centerY - 26;
  const yPoint = centerY + 106;

  const topLeft: [number, number] = [centerX - 74, yTop];
  const topCenter: [number, number] = [centerX, yTop];
  const topRight: [number, number] = [centerX + 74, yTop];
  const left: [number, number] = [centerX - 126, yGirdle];
  const gLeft: [number, number] = [centerX - 44, yGirdle];
  const gRight: [number, number] = [centerX + 44, yGirdle];
  const right: [number, number] = [centerX + 126, yGirdle];
  const point: [number, number] = [centerX, yPoint];

  // Fill the base silhouette so adjacent facets have zero subpixel seams.
  context.beginPath();
  context.moveTo(...left);
  context.lineTo(...topLeft);
  context.lineTo(...topRight);
  context.lineTo(...right);
  context.lineTo(...point);
  context.closePath();
  context.fillStyle = palette.mid;
  context.fill();

  // Crown: 5 clean W-zigzag facets from left to right.
  fillFacet(context, [left, topLeft, gLeft], "#44b3ff", "#1784f5");
  fillFacet(context, [topLeft, topCenter, gLeft], "#a8e3ff", "#6bc6ff");

  context.beginPath();
  context.moveTo(...gLeft);
  context.lineTo(...topCenter);
  context.lineTo(...gRight);
  context.closePath();
  const centerCrown = context.createLinearGradient(centerX, yTop, centerX, yGirdle);
  centerCrown.addColorStop(0, "#4ab5ff");
  centerCrown.addColorStop(1, "#d6f3ff");
  context.fillStyle = centerCrown;
  context.fill();

  fillFacet(context, [topCenter, topRight, gRight], "#80d1ff", "#2c99ff");
  fillFacet(context, [gRight, topRight, right], "#3ba6ff", "#1273eb");

  // Pavilion: 3 clean facets converging to the bottom culet.
  fillFacet(context, [left, gLeft, point], "#42b2ff", "#1c7bf2");

  context.beginPath();
  context.moveTo(...gLeft);
  context.lineTo(...gRight);
  context.lineTo(...point);
  context.closePath();
  const centerPavilion = context.createLinearGradient(centerX, yGirdle, centerX, yPoint);
  centerPavilion.addColorStop(0, "#c8efff");
  centerPavilion.addColorStop(0.35, "#58b9ff");
  centerPavilion.addColorStop(1, "#2185f9");
  context.fillStyle = centerPavilion;
  context.fill();

  fillFacet(context, [gRight, right, point], "#38a0ff", "#1061db");
}

function drawCertificateEmblem(
  context: CanvasRenderingContext2D,
  tier: ContributorRecognitionTier,
) {
  if (tier.id === "diamond") {
    context.save();
    context.translate(600, 386);
    context.scale(1.16, 1.16);
    context.translate(-600, -315);
    drawDiamondGem(context, 600, 315, tier);
    context.restore();
  } else {
    context.save();
    context.translate(600, 386);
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

  const canvas = document.createElement("canvas");
  canvas.width = 1200;
  canvas.height = 1470;
  const context = canvas.getContext("2d");
  if (!context) throw new Error("PNG generation is not supported in this browser.");
  const assemblyLogo = await loadAssemblyLogo();
  const palette = certificatePalette(tier);

  context.save();
  roundedRect(context, 0, 0, canvas.width, canvas.height, 42);
  context.fillStyle = "#ffffff";
  context.fill();
  context.clip();

  // Soft cool gray-blue header melting into clean white across the middle.
  const bgGradient = context.createLinearGradient(0, 0, 0, canvas.height);
  bgGradient.addColorStop(0, "#e6ebf3");
  bgGradient.addColorStop(0.05, "#ecf0f8");
  bgGradient.addColorStop(0.45, "#ecf0f8");
  bgGradient.addColorStop(0.48, "#eff3f9");
  bgGradient.addColorStop(0.5, "#f3f6f9");
  bgGradient.addColorStop(0.52, "#f9f9fb");
  bgGradient.addColorStop(0.55, "#fefdfd");
  bgGradient.addColorStop(1, "#fefdfd");
  context.fillStyle = bgGradient;
  context.fillRect(0, 0, canvas.width, canvas.height);

  // Top-left dotted A and Assembly bold serif wordmark + tagline.
  context.drawImage(assemblyLogo, 40, 34, 124, 132);
  context.fillStyle = "#111111";
  context.strokeStyle = "#111111";
  context.lineWidth = 1.6;
  context.textAlign = "left";
  context.font = "900 54px Georgia, serif";
  context.strokeText("SSEMBLY", 151, 100);
  context.fillText("SSEMBLY", 151, 100);
  context.font = "700 18px Arial, sans-serif";
  context.fillText("Let intelligence challenge itself", 153, 136);

  // Top-right QR verification code aligned with the Assembly header band.
  const qrMatrix = createRecognitionQrMatrix(verifyUrl.toString());
  const qrModuleSize = 2;
  const qrRenderedSize = qrMatrix.length * qrModuleSize;
  const qrOriginX = 1146 - qrRenderedSize;
  const qrOriginY = 48;
  context.fillStyle = "#08111d";
  for (let row = 0; row < qrMatrix.length; row += 1) {
    for (let column = 0; column < qrMatrix.length; column += 1) {
      if (qrMatrix[row][column]) {
        context.fillRect(
          qrOriginX + column * qrModuleSize,
          qrOriginY + row * qrModuleSize,
          qrModuleSize,
          qrModuleSize,
        );
      }
    }
  }

  // Centered recognition title, tier emblem, and subtitle.
  context.textAlign = "center";
  context.fillStyle = "#111111";
  context.font = "700 26px Georgia, serif";
  context.fillText("A NOTE OF RECOGNITION", 600, 218);

  drawCertificateEmblem(context, tier);

  context.fillStyle = "#161616";
  context.font = "italic 500 24px Georgia, serif";
  context.fillText(
    "For making Assembly better through meaningful contributions",
    600,
    588,
    1080,
  );

  // Presentation heading, script recipient name, and tier label.
  context.fillStyle = "#111111";
  context.font = "700 28px Georgia, serif";
  context.fillText("This recognition is presented to", 600, 746);

  const displayName = name.trim().slice(0, 48);
  const nameFontFamily =
    getComputedStyle(document.documentElement).getPropertyValue("--font-dancing-script").trim() ||
    '"Dancing Script", cursive';
  let nameFontSize = 98;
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
  while (context.measureText(displayName).width > 1040 && nameFontSize > 38) {
    nameFontSize -= 1;
    context.font = `${nameFontWeight} ${nameFontSize}px ${nameFontFamily}`;
  }
  context.fillText(displayName, 600, 858, 1040);

  context.fillStyle = palette.label;
  context.font = "700 24px Georgia, serif";
  context.fillText(tier.name.toUpperCase() + " CONTRIBUTOR", 600, 926);

  // Two-column metadata block matching the reference layout.
  const issuedDate = new Intl.DateTimeFormat("en", { dateStyle: "medium" }).format(new Date());
  context.textAlign = "left";
  context.fillStyle = "#111111";
  context.font = "700 24px Georgia, serif";
  context.fillText("GitHub: " + profile.login, 58, 1048, 660);
  context.fillText("Repo: anubhab7105/Assembly", 58, 1102, 660);
  context.fillText("No. of PR(s) Merged: " + merged, 768, 1048, 380);
  context.fillText("Issued: " + issuedDate, 768, 1102, 380);

  // Bottom community motto above the dual-curve footer wave.
  context.textAlign = "center";
  context.fillStyle = "#111111";
  context.font = "700 19px Georgia, serif";
  context.fillText("“For The Developers, By The Developers”", 600, 1212);

  // Tier-colored dual swoosh layered over a solid black wave footer.
  context.beginPath();
  context.moveTo(0, 1300);
  context.bezierCurveTo(220, 1380, 380, 1392, 490, 1366);
  context.bezierCurveTo(720, 1366, 980, 1326, 1200, 1204);
  context.lineTo(1200, 1470);
  context.lineTo(0, 1470);
  context.closePath();
  context.fillStyle = "#050505";
  context.fill();

  context.beginPath();
  context.moveTo(0, 1236);
  context.bezierCurveTo(260, 1324, 520, 1386, 830, 1408);
  context.bezierCurveTo(500, 1432, 240, 1386, 0, 1300);
  context.closePath();
  context.fillStyle = palette.wave;
  context.fill();

  context.beginPath();
  context.moveTo(359, 1338);
  context.bezierCurveTo(580, 1386, 940, 1315, 1200, 1166);
  context.lineTo(1200, 1206);
  context.bezierCurveTo(960, 1344, 680, 1378, 490, 1366);
  context.lineTo(420, 1386);
  context.closePath();
  context.fillStyle = palette.wave;
  context.fill();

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

  useEffect(() => {
    return () => {
      verificationRequestRef.current += 1;
      sharePreparationRef.current += 1;
    };
  }, []);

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
    <div className={`recognition-workspace${result ? " recognition-workspace--verified" : " recognition-workspace--centered"}`}>
      <div className="recognition-lookup-column">
        <div className="recognition-claim-copy">
          <h2>Make it <em>official.</em></h2>
          <p>
            Enter your GitHub username. We&apos;ll check the public contribution
            record and generate a certificate with a QR code that opens its
            verification page.
          </p>
        </div>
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
      </div>

      {result && (
        <section className={`recognition-panel recognition-results${currentTier ? ` recognition-tier-${currentTier.id}` : ""}`} aria-live="polite">
          <div className="recognition-results-heading">
            <div className="recognition-profile">
              <NextImage
                src={result.profile.avatar_url}
                alt=""
                width={58}
                height={58}
                unoptimized
              />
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
