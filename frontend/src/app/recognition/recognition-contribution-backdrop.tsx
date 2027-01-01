"use client";

import { useEffect, useRef } from "react";
import { startVisibleLoop } from "@/lib/visible-loop";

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

function targetLevel(
  cell: CellState,
  timeSec: number,
  cols: number,
  totalRows: number,
): number {
  // Keep the ambient marigold heatmap and gentle twinkle; no logo-shaped overlay.
  const nx = cell.col / Math.max(1, cols - 1);
  const ny = cell.row / Math.max(1, totalRows - 1);
  const sweep = Math.sin(nx * 9.0 - timeSec * 1.15 + ny * 3.0) * 0.5 + 0.5;
  const cross = Math.sin(nx * 17 - ny * 6.5 + timeSec * 0.75) * 0.5 + 0.5;
  const twinkle = Math.sin(timeSec * cell.freq + cell.phase) * 0.5 + 0.5;
  const sparkle = Math.pow(twinkle, 2.2);
  const combined = sweep * 0.36 + cross * 0.22 + sparkle * 0.42 + cell.bias * 0.26;

  return combined < 0.48 ? 0 : combined < 0.64 ? 0.95 : combined < 0.8 ? 1.65 : 2.35;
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

      cells = [];
      for (let col = 0; col < cols; col++) {
        for (let row = 0; row < totalRows; row++) {
          const r1 = hash2d(col, row);
          const r2 = hash2d(col + 19, row + 7);
          const cell: CellState = {
            col,
            row,
            phase: r1 * Math.PI * 2,
            freq: 1.1 + r2 * 1.75,
            bias: r2 - 0.35,
            value: 0,
          };
          cell.value = targetLevel(cell, elapsedSec, cols, totalRows);
          cells.push(cell);
        }
      }
    };

    const drawFrame = (dtSec: number) => {
      elapsedSec += dtSec;
      const pitch = cellSize + gap;
      const radius = cellSize <= 16 ? 3 : 4.5;

      ctx.clearRect(0, 0, width, height);

      const glowCenterX = width * 0.72;
      const glowCenterY = height * 0.46;
      const glow = ctx.createRadialGradient(
        glowCenterX,
        glowCenterY,
        24,
        glowCenterX,
        glowCenterY,
        Math.max(280, width * 0.44),
      );
      glow.addColorStop(0, "rgba(234, 162, 33, 0.16)");
      glow.addColorStop(1, "rgba(7, 17, 29, 0)");
      ctx.fillStyle = glow;
      ctx.fillRect(0, 0, width, height);

      const ease = dtSec > 0 ? Math.min(1, dtSec * 5.0) : 1;
      for (const cell of cells) {
        const target = targetLevel(cell, elapsedSec, cols, totalRows);
        cell.value += (target - cell.value) * ease;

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


    };

    buildGrid();
    drawFrame(0);

    const handleResize = () => {
      buildGrid();
      drawFrame(0);
    };
    window.addEventListener("resize", handleResize);

    const visibilityTarget = host.parentElement ?? host;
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
        position: "absolute",
        inset: 0,
        width: "100%",
        height: "100%",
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
