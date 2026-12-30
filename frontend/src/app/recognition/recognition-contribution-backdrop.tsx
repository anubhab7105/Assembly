"use client";

import { useEffect, useRef } from "react";
import { startVisibleLoop } from "@/lib/visible-loop";

const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"] as const;

// Halftone dotted "A" mark geometry [gx, gy, radius] matching BrandDottedAMark
const AURA_DOTS: readonly [number, number, number][] = [
  [-0.173, -0.959, 0.065], [-0.015, -0.963, 0.061], [0.138, -0.971, 0.052], [-0.264, -0.803, 0.059],
  [-0.103, -0.804, 0.058], [0.056, -0.807, 0.055], [0.207, -0.817, 0.044], [-0.336, -0.636, 0.064],
  [-0.172, -0.634, 0.067], [-0.012, -0.636, 0.064], [0.131, -0.655, 0.045], [0.284, -0.664, 0.036],
  [-0.417, -0.47, 0.068], [-0.291, -0.507, 0.032], [-0.143, -0.52, 0.018], [0.049, -0.49, 0.048],
  [0.201, -0.5, 0.038], [0.357, -0.506, 0.033], [-0.499, -0.313, 0.064], [-0.375, -0.351, 0.025],
  [-0.217, -0.355, 0.021], [0.131, -0.331, 0.045], [0.285, -0.339, 0.037], [0.439, -0.346, 0.03],
  [-0.589, -0.157, 0.058], [-0.456, -0.185, 0.03], [-0.298, -0.19, 0.025], [0.207, -0.17, 0.045],
  [0.361, -0.178, 0.036], [0.513, -0.187, 0.027], [-0.669, 0.002, 0.055], [-0.534, -0.024, 0.029],
  [0.291, -0.009, 0.043], [0.45, -0.012, 0.041], [0.598, -0.026, 0.026], [-0.755, 0.163, 0.054],
  [-0.611, 0.146, 0.036], [-0.457, 0.137, 0.028], [0.36, 0.145, 0.035], [0.523, 0.146, 0.036],
  [0.675, 0.136, 0.026], [-0.836, 0.322, 0.05], [-0.681, 0.315, 0.043], [-0.524, 0.31, 0.039],
  [-0.355, 0.316, 0.045], [-0.196, 0.314, 0.043], [-0.038, 0.31, 0.038], [0.117, 0.303, 0.032],
  [0.265, 0.289, 0.018], [0.442, 0.304, 0.032], [0.601, 0.301, 0.03], [0.759, 0.297, 0.025],
  [-0.924, 0.48, 0.047], [-0.765, 0.477, 0.044], [-0.588, 0.492, 0.058], [-0.43, 0.488, 0.055],
  [-0.3, 0.456, 0.023], [-0.118, 0.476, 0.043], [0.035, 0.468, 0.035], [0.197, 0.467, 0.034],
  [0.353, 0.462, 0.028], [0.516, 0.463, 0.029], [0.677, 0.462, 0.029], [0.832, 0.455, 0.022],
  [-1.0, 0.643, 0.048], [-0.839, 0.642, 0.047], [-0.675, 0.645, 0.05], [-0.527, 0.631, 0.035],
  [0.123, 0.632, 0.037], [0.277, 0.625, 0.029], [0.437, 0.623, 0.028], [0.599, 0.623, 0.028],
  [0.757, 0.619, 0.024], [0.918, 0.618, 0.023], [-0.92, 0.808, 0.051], [-0.762, 0.804, 0.047],
  [0.357, 0.79, 0.033], [0.517, 0.787, 0.03], [0.676, 0.785, 0.028], [0.835, 0.782, 0.024],
  [1.0, 0.785, 0.028], [-0.995, 0.971, 0.053], [-0.835, 0.97, 0.051], [0.604, 0.951, 0.033],
  [0.761, 0.947, 0.028], [0.926, 0.95, 0.031],
];

// Level 0 resting cell + Assembly marigold yellow contribution levels (1-4)
const LEVEL_COLORS: readonly [number, number, number][] = [
  [14, 24, 38],
  [58, 42, 16],
  [122, 82, 18],
  [234, 162, 33],
  [255, 203, 87],
];

type CellState = {
  col: number;
  row: number;
  phase: number;
  freq: number;
  bias: number;
  markWeight: number;
  markRadius: number;
  markProgress: number;
  value: number;
};

function hash2d(col: number, row: number): number {
  const n = Math.sin(col * 127.1 + row * 311.7) * 43758.5453123;
  return n - Math.floor(n);
}

function mixChannel(a: number, b: number, t: number): number {
  return Math.round(a + (b - a) * t);
}

function colorForLevel(level: number): string {
  const clamped = Math.max(0, Math.min(4, level));
  const lo = Math.floor(clamped);
  const hi = Math.min(4, lo + 1);
  const frac = clamped - lo;
  const c0 = LEVEL_COLORS[lo];
  const c1 = LEVEL_COLORS[hi];
  return `rgb(${mixChannel(c0[0], c1[0], frac)}, ${mixChannel(c0[1], c1[1], frac)}, ${mixChannel(c0[2], c1[2], frac)})`;
}

function sampleAuraMark(ux: number, uy: number): number {
  if (Math.abs(ux) > 1.15 || Math.abs(uy) > 1.15) return 0;
  let best = 0;
  for (let i = 0; i < AURA_DOTS.length; i++) {
    const [gx, gy, gr] = AURA_DOTS[i];
    const dist = Math.hypot(ux - gx, uy - gy);
    const spread = Math.max(0.115, gr * 2.2);
    const proximity = Math.exp(-Math.pow(dist / spread, 2));
    const halftoneWeight = 0.52 + 0.48 * Math.min(1, gr / 0.056);
    const score = proximity * halftoneWeight;
    if (score > best) best = score;
  }
  return best;
}

function smoothstep(edge0: number, edge1: number, x: number): number {
  const t = Math.max(0, Math.min(1, (x - edge0) / Math.max(0.0001, edge1 - edge0)));
  return t * t * (3 - 2 * t);
}

function markPresence(progress: number, timeSec: number): number {
  // Diagonal wave sweeps in -> reveals "A" -> holds with shimmer -> wave sweeps out -> pure shimmering grid
  const t = timeSec % 9.5;
  if (t < 1.8) return smoothstep(progress * 0.65, progress * 0.65 + 0.35, t / 1.8);
  if (t < 4.8) return 1;
  if (t < 6.6) return 1 - smoothstep(progress * 0.65, progress * 0.65 + 0.35, (t - 4.8) / 1.8);
  return 0;
}

function targetLevel(
  cell: CellState,
  timeSec: number,
  cols: number,
  totalRows: number,
  reducedMotion: boolean,
): number {
  // Background shimmering marigold + dark heatmap ("tip kore jole-nebha" twinkle + gentle wave)
  const nx = cell.col / Math.max(1, cols - 1);
  const ny = cell.row / Math.max(1, totalRows - 1);
  const sweep = Math.sin(nx * 9.0 - timeSec * 1.15 + ny * 3.0) * 0.5 + 0.5;
  const cross = Math.sin(nx * 17 - ny * 6.5 + timeSec * 0.75) * 0.5 + 0.5;
  const twinkle = Math.sin(timeSec * cell.freq + cell.phase) * 0.5 + 0.5;
  const sparkle = Math.pow(twinkle, 2.2);
  const combined = sweep * 0.36 + cross * 0.22 + sparkle * 0.42 + cell.bias * 0.26;

  const ambient =
    combined < 0.48 ? 0 :
    combined < 0.64 ? 0.95 :
    combined < 0.8 ? 1.65 : 2.35;

  const presence = reducedMotion ? 1 : markPresence(cell.markProgress, timeSec);

  if (cell.markWeight > 0.32 && presence > 0.02) {
    const ring = reducedMotion ? 0.65 : (((timeSec * 0.36) % 1 + 1) % 1) * 2.2 - 0.2;
    const ripple = Math.exp(-Math.pow(cell.markRadius - ring, 2) / 0.06);
    const letterLevel = Math.min(
      4,
      2.1 + cell.markWeight * 1.2 + ripple * 0.9 + sparkle * 0.35,
    );
    return ambient + (Math.max(ambient, letterLevel) - ambient) * presence;
  }

  // Only soften the cavity around A while the wave has revealed it; completely seamless when vanished
  if (cell.markRadius < 1.28 && presence > 0.02) {
    return ambient * (1 - 0.62 * presence);
  }

  return ambient;
}

function drawRoundedRect(
  ctx: CanvasRenderingContext2D,
  x: number,
  y: number,
  size: number,
  radius: number,
) {
  const r = Math.min(radius, size / 2);
  ctx.beginPath();
  ctx.moveTo(x + r, y);
  ctx.lineTo(x + size - r, y);
  ctx.quadraticCurveTo(x + size, y, x + size, y + r);
  ctx.lineTo(x + size, y + size - r);
  ctx.quadraticCurveTo(x + size, y + size, x + size - r, y + size);
  ctx.lineTo(x + r, y + size);
  ctx.quadraticCurveTo(x, y + size, x, y + size - r);
  ctx.lineTo(x, y + r);
  ctx.quadraticCurveTo(x, y, x + r, y);
  ctx.closePath();
}

export function RecognitionContributionBackdrop() {
  const hostRef = useRef<HTMLDivElement>(null);
  const canvasRef = useRef<HTMLCanvasElement>(null);

  useEffect(() => {
    const host = hostRef.current;
    const canvas = canvasRef.current;
    if (!host || !canvas) return undefined;

    const ctx = canvas.getContext("2d");
    if (!ctx) return undefined;

    const motionQuery =
      typeof window.matchMedia === "function"
        ? window.matchMedia("(prefers-reduced-motion: reduce)")
        : null;
    let prefersReducedMotion = motionQuery?.matches ?? false;

    let width = 0;
    let height = 0;
    let cols = 0;
    let totalRows = 0;
    let cellSize = 24;
    let gap = 5;
    let originX = 0;
    let originY = 0;
    let labelRow = 3;
    let markCenterX = 0;
    let markCenterY = 0;
    let cells: CellState[] = [];
    let elapsedSec = 0;

    const buildGrid = () => {
      const rect = host.getBoundingClientRect();
      const dpr = Math.min(window.devicePixelRatio || 1, 2);
      width = Math.max(320, Math.floor(rect.width));
      height = Math.max(420, Math.floor(rect.height));

      canvas.width = Math.floor(width * dpr);
      canvas.height = Math.floor(height * dpr);
      ctx.setTransform(dpr, 0, 0, dpr, 0, 0);

      gap = width < 640 ? 3 : 5;
      cellSize = width < 640 ? 14 : 23;

      const pitch = cellSize + gap;
      cols = Math.max(20, Math.ceil((width + gap) / pitch) + 1);
      totalRows = Math.max(14, Math.ceil((height + gap) / pitch) + 2);

      const gridWidth = cols * pitch - gap;
      const gridHeight = totalRows * pitch - gap;

      originX = Math.floor((width - gridWidth) / 2);
      originY = Math.floor((height - gridHeight) / 2);

      const heroBandTop = width < 640 ? 112 : 148;
      labelRow = Math.max(2, Math.min(totalRows - 12, Math.round((heroBandTop - originY) / pitch)));

      // Position the dotted "A" silhouette cleanly inside the contribution tiles on the right side
      const markHalfSpan = width < 640 ? 110 : 185;
      markCenterX = width < 640 ? width * 0.72 : Math.min(width - markHalfSpan - 32, width * 0.74);
      markCenterY = Math.max(originY + (labelRow + 6.2) * pitch, Math.min(height * 0.48, 360));

      cells = [];
      for (let col = 0; col < cols; col++) {
        for (let row = 0; row < totalRows; row++) {
          const cx = originX + col * pitch + cellSize / 2;
          const cy = originY + row * pitch + cellSize / 2;
          const ux = (cx - markCenterX) / markHalfSpan;
          const uy = (cy - markCenterY) / markHalfSpan;
          const markWeight = row >= labelRow ? sampleAuraMark(ux, uy) : 0;
          const markRadius = Math.hypot(ux, uy);
          const markProgress = Math.max(0, Math.min(1, (ux + uy * 0.28 + 1.1) / 2.2));

          const r1 = hash2d(col, row);
          const r2 = hash2d(col + 19, row + 7);
          const cell: CellState = {
            col,
            row,
            phase: r1 * Math.PI * 2,
            freq: 1.1 + r2 * 1.75,
            bias: r2 - 0.35,
            markWeight,
            markRadius,
            markProgress,
            value: 0,
          };
          cell.value = targetLevel(cell, elapsedSec, cols, totalRows, prefersReducedMotion);
          cells.push(cell);
        }
      }
    };

    const drawFrame = (dtSec: number) => {
      elapsedSec += dtSec;
      const pitch = cellSize + gap;
      const radius = cellSize <= 16 ? 3 : 4.5;

      ctx.clearRect(0, 0, width, height);

      const glow = ctx.createRadialGradient(
        markCenterX,
        markCenterY,
        24,
        markCenterX,
        markCenterY,
        Math.max(280, width * 0.44),
      );
      glow.addColorStop(0, "rgba(234, 162, 33, 0.16)");
      glow.addColorStop(1, "rgba(7, 17, 29, 0)");
      ctx.fillStyle = glow;
      ctx.fillRect(0, 0, width, height);

      const ease = dtSec > 0 ? Math.min(1, dtSec * 5.0) : 1;
      for (const cell of cells) {
        const target = targetLevel(cell, elapsedSec, cols, totalRows, prefersReducedMotion);
        cell.value += (target - cell.value) * ease;

        // Start contribution squares cleanly below the month labels header strip.
        if (cell.row < labelRow) continue;

        const x = originX + cell.col * pitch;
        const y = originY + cell.row * pitch;

        drawRoundedRect(ctx, x, y, cellSize, radius);
        ctx.fillStyle = colorForLevel(cell.value);
        ctx.fill();

        ctx.strokeStyle =
          cell.value > 2.6
            ? "rgba(255, 203, 87, 0.46)"
            : "rgba(255, 255, 255, 0.04)";
        ctx.lineWidth = 1;
        ctx.stroke();
      }

      const labelY = originY + labelRow * pitch - 8;
      if (labelY > 86) {
        ctx.font = width < 640 ? '500 11px "Schibsted Grotesk", sans-serif' : '500 13px "Schibsted Grotesk", sans-serif';
        ctx.fillStyle = "rgba(246, 248, 250, 0.92)";
        ctx.textBaseline = "bottom";
        const labelStep = Math.max(4, Math.floor(cols / 10));
        for (let col = 1; col < cols - 1; col += labelStep) {
          const month = MONTHS[Math.floor((col / labelStep) % MONTHS.length)];
          ctx.fillText(month, originX + col * pitch, labelY);
        }
      }
    };

    buildGrid();
    drawFrame(0);

    const handleResize = () => {
      buildGrid();
      drawFrame(0);
    };
    window.addEventListener("resize", handleResize);

    const visibilityTarget = host.closest(".recognition-hero") ?? host;
    let stopLoop: (() => void) | undefined;

    const startLoop = () => {
      if (prefersReducedMotion || stopLoop) return;
      stopLoop = startVisibleLoop(visibilityTarget, (elapsedMs) => {
        const dtSec = Math.min(elapsedMs, 100) / 1000;
        drawFrame(dtSec);
      });
    };

    const handleMotionPreferenceChange = (event: MediaQueryListEvent) => {
      prefersReducedMotion = event.matches;
      if (prefersReducedMotion) {
        stopLoop?.();
        stopLoop = undefined;
        drawFrame(0);
        return;
      }

      drawFrame(0);
      startLoop();
    };

    startLoop();
    motionQuery?.addEventListener("change", handleMotionPreferenceChange);

    return () => {
      motionQuery?.removeEventListener("change", handleMotionPreferenceChange);
      stopLoop?.();
      window.removeEventListener("resize", handleResize);
    };
  }, []);

  return (
    <div
      ref={hostRef}
      className="recognition-backdrop"
      aria-hidden="true"
      style={{
        position: "fixed",
        inset: 0,
        zIndex: 0,
        background: "#07111d",
        pointerEvents: "none",
      }}
    >
      <canvas
        ref={canvasRef}
        className="recognition-backdrop-canvas"
        style={{ display: "block", width: "100%", height: "100%" }}
      />
    </div>
  );
}
