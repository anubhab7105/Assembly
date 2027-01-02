// @vitest-environment jsdom
import { act, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { FakeIntersectionObserver, installIntersectionObserver } from "@/test-utils/browser-fakes";
import { AnimatedStatNumber } from "./animated-stat-number";

function stubMatchMedia(reduced: boolean) {
  vi.stubGlobal(
    "matchMedia",
    vi.fn((query: string) => ({
      matches: reduced && query === "(prefers-reduced-motion: reduce)",
      media: query,
      onchange: null,
      addListener: vi.fn(),
      removeListener: vi.fn(),
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
      dispatchEvent: vi.fn(),
    })),
  );
}

describe("AnimatedStatNumber", () => {
  beforeEach(() => {
    installIntersectionObserver();
    stubMatchMedia(false);
  });

  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it("keeps the final value immediately when reduced motion is enabled", () => {
    stubMatchMedia(true);

    render(<AnimatedStatNumber value={127} statKey="reduced-motion-test" />);
    expect(screen.getByLabelText("127").textContent).toBe("127");
    expect(FakeIntersectionObserver.all).toHaveLength(0);
  });

  it("counts from 0 to target once on scroll and does not replay after remount", () => {
    let now = 1000;
    vi.spyOn(performance, "now").mockImplementation(() => now);
    const frameCallbacks: FrameRequestCallback[] = [];
    vi.stubGlobal("requestAnimationFrame", (cb: FrameRequestCallback) => {
      frameCallbacks.push(cb);
      return frameCallbacks.length;
    });
    vi.stubGlobal("cancelAnimationFrame", vi.fn());

    const firstRender = render(
      <AnimatedStatNumber value={100} durationMs={1000} statKey="play-once-test" />,
    );
    const observer = FakeIntersectionObserver.all[0];
    expect(observer).toBeDefined();

    act(() => {
      observer.send(true);
    });
    expect(observer.isClosed).toBe(true);
    expect(screen.getByLabelText("100").textContent).toBe("0");

    act(() => {
      now = 1500;
      const cb = frameCallbacks.shift();
      cb?.(1500);
    });
    const midValue = Number(screen.getByLabelText("100").textContent);
    expect(midValue).toBeGreaterThan(0);
    expect(midValue).toBeLessThan(100);

    act(() => {
      now = 2000;
      const cb = frameCallbacks.shift();
      cb?.(2000);
    });
    expect(screen.getByLabelText("100").textContent).toBe("100");

    firstRender.unmount();
    FakeIntersectionObserver.all = [];

    render(<AnimatedStatNumber value={100} durationMs={1000} statKey="play-once-test" />);
    expect(FakeIntersectionObserver.all).toHaveLength(0);
    expect(screen.getByLabelText("100").textContent).toBe("100");
  });
});
