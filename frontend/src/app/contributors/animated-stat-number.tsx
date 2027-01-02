"use client";

import { useEffect, useRef, useState } from "react";

const completedStatKeys = new Set<string>();

type AnimatedStatNumberProps = {
  value: number;
  durationMs?: number;
  statKey?: string;
};

/**
 * Counts a contributor statistic up from 0 once per app session when scrolled into view.
 */
export function AnimatedStatNumber({
  value,
  durationMs = 950,
  statKey,
}: AnimatedStatNumberProps) {
  const target = Math.max(0, Math.round(value));
  const key = statKey ?? String(target);
  const [animatedValue, setAnimatedValue] = useState<number | null>(null);
  const elementRef = useRef<HTMLElement | null>(null);

  useEffect(() => {
    const element = elementRef.current;
    if (!element || target <= 0 || completedStatKeys.has(key)) {
      return;
    }

    const reducedMotion =
      typeof window !== "undefined" &&
      typeof window.matchMedia === "function" &&
      window.matchMedia("(prefers-reduced-motion: reduce)").matches;
    if (reducedMotion || typeof IntersectionObserver === "undefined") {
      completedStatKeys.add(key);
      return;
    }

    let rafId = 0;
    let started = false;

    const stopAnimation = () => {
      if (rafId) {
        cancelAnimationFrame(rafId);
        rafId = 0;
      }
    };

    const startCountUp = () => {
      stopAnimation();
      completedStatKeys.add(key);
      const startTime = performance.now();
      setAnimatedValue(0);

      const step = (now: number) => {
        const elapsed = now - startTime;
        const progress = durationMs <= 0 ? 1 : Math.min(1, elapsed / durationMs);
        const eased = 1 - Math.pow(1 - progress, 3);
        const nextValue = Math.round(target * eased);
        setAnimatedValue(nextValue);

        if (progress < 1) {
          rafId = requestAnimationFrame(step);
        } else {
          rafId = 0;
          setAnimatedValue(null);
        }
      };

      rafId = requestAnimationFrame(step);
    };

    const observer = new IntersectionObserver(
      (entries) => {
        for (const entry of entries) {
          if (entry.isIntersecting && !started) {
            started = true;
            observer.disconnect();
            startCountUp();
            break;
          }
        }
      },
      { threshold: 0.2 },
    );

    observer.observe(element);

    return () => {
      stopAnimation();
      observer.disconnect();
    };
  }, [target, durationMs, key]);

  return (
    <strong
      ref={elementRef}
      aria-label={String(target)}
      style={{ minWidth: `${String(target).length}ch` }}
    >
      {animatedValue ?? target}
    </strong>
  );
}
