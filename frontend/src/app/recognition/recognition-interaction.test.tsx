// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { RecognitionContributionBackdrop } from "./recognition-contribution-backdrop";
import { RecognitionNoteButton } from "./recognition-note-button";
import { startVisibleLoop } from "@/lib/visible-loop";

vi.mock("@/lib/visible-loop", () => ({
  startVisibleLoop: vi.fn(),
}));

const visibleLoopMock = vi.mocked(startVisibleLoop);
const motionListeners = new Set<(event: MediaQueryListEvent) => void>();
let mediaQuery: MediaQueryList;
let originalMatchMedia: PropertyDescriptor | undefined;

function installMotionQuery(initialMatches = false) {
  motionListeners.clear();
  const addEventListener = vi.fn(
    (_type: string, listener: (event: MediaQueryListEvent) => void) => {
      motionListeners.add(listener);
    },
  );
  const removeEventListener = vi.fn(
    (_type: string, listener: (event: MediaQueryListEvent) => void) => {
      motionListeners.delete(listener);
    },
  );

  mediaQuery = {
    matches: initialMatches,
    addEventListener,
    removeEventListener,
  } as unknown as MediaQueryList;

  originalMatchMedia = Object.getOwnPropertyDescriptor(window, "matchMedia");
  Object.defineProperty(window, "matchMedia", {
    configurable: true,
    value: vi.fn(() => mediaQuery),
  });

  return (matches: boolean) => {
    Object.defineProperty(mediaQuery, "matches", {
      configurable: true,
      value: matches,
    });
    for (const listener of [...motionListeners]) {
      listener({ matches } as MediaQueryListEvent);
    }
  };
}

beforeEach(() => {
  vi.clearAllMocks();
  motionListeners.clear();
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  if (originalMatchMedia) {
    Object.defineProperty(window, "matchMedia", originalMatchMedia);
  } else {
    Reflect.deleteProperty(window, "matchMedia");
  }
  originalMatchMedia = undefined;
  motionListeners.clear();
  vi.useRealTimers();
});

describe("RecognitionContributionBackdrop", () => {

  it("observes the containing contributors hero on /contributors", () => {
    installMotionQuery(false);
    const stop = vi.fn();
    visibleLoopMock.mockReturnValueOnce(stop);

    const gradient = { addColorStop: vi.fn() };
    const context = new Proxy<Record<string, unknown>>({}, {
      get(_target, property) {
        if (property === "createRadialGradient") return vi.fn(() => gradient);
        return vi.fn();
      },
    }) as unknown as CanvasRenderingContext2D;
    vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockReturnValue(context);

    const { container, unmount } = render(
      <main className="assembly-contributors-page">
        <section className="assembly-contributors-hero">
          <RecognitionContributionBackdrop />
        </section>
      </main>,
    );
    const contributorsHero = container.querySelector(".assembly-contributors-hero");
    expect(contributorsHero).not.toBeNull();
    expect(visibleLoopMock).toHaveBeenCalledTimes(1);
    expect(visibleLoopMock).toHaveBeenCalledWith(contributorsHero, expect.any(Function));

    unmount();
    expect(stop).toHaveBeenCalledTimes(1);
  });

  it("tracks reduced-motion changes and watches the hero section visibility", () => {
    const setReducedMotion = installMotionQuery(false);
    const firstStop = vi.fn();
    const secondStop = vi.fn();
    visibleLoopMock.mockReturnValueOnce(firstStop).mockReturnValueOnce(secondStop);

    const gradient = { addColorStop: vi.fn() };
    const clearRect = vi.fn();
    const context = new Proxy<Record<string, unknown>>({}, {
      get(_target, property) {
        if (property === "createRadialGradient") return vi.fn(() => gradient);
        if (property === "clearRect") return clearRect;
        return vi.fn();
      },
    }) as unknown as CanvasRenderingContext2D;
    vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockReturnValue(context);

    const { container, unmount } = render(
      <section className="recognition-hero">
        <RecognitionContributionBackdrop />
      </section>,
    );
    const hero = container.querySelector(".recognition-hero");
    expect(hero).not.toBeNull();
    expect(visibleLoopMock).toHaveBeenCalledTimes(1);
    expect(visibleLoopMock).toHaveBeenCalledWith(hero, expect.any(Function));
    expect(mediaQuery.addEventListener).toHaveBeenCalledWith("change", expect.any(Function));

    const initialDrawCount = clearRect.mock.calls.length;
    setReducedMotion(true);
    expect(firstStop).toHaveBeenCalledTimes(1);
    expect(clearRect.mock.calls.length).toBeGreaterThan(initialDrawCount);
    expect(visibleLoopMock).toHaveBeenCalledTimes(1);

    setReducedMotion(false);
    expect(visibleLoopMock).toHaveBeenCalledTimes(2);
    expect(visibleLoopMock).toHaveBeenLastCalledWith(hero, expect.any(Function));

    unmount();
    expect(secondStop).toHaveBeenCalledTimes(1);
    expect(mediaQuery.removeEventListener).toHaveBeenCalledWith("change", expect.any(Function));
  });
});

describe("RecognitionNoteButton", () => {
  it("leaves touch activation to click and opens on the first tap", () => {
    render(<RecognitionNoteButton />);
    const button = screen.getByRole("button", {
      name: "How recognition badges are calculated",
    });
    const wrapper = button.parentElement;
    expect(wrapper).not.toBeNull();
    expect(button.getAttribute("aria-expanded")).toBe("false");

    fireEvent.pointerEnter(wrapper!, { pointerType: "touch" });
    expect(button.getAttribute("aria-expanded")).toBe("false");

    fireEvent.click(button);
    expect(button.getAttribute("aria-expanded")).toBe("true");

    fireEvent.pointerLeave(wrapper!, { pointerType: "touch" });
    expect(button.getAttribute("aria-expanded")).toBe("true");
  });

  it("keeps the note open across the hover gap and dismisses after leaving the note", () => {
    vi.useFakeTimers();
    render(<RecognitionNoteButton />);
    const button = screen.getByRole("button", {
      name: "How recognition badges are calculated",
    });
    const wrapper = button.parentElement;
    expect(wrapper).not.toBeNull();

    fireEvent.pointerEnter(wrapper!, { pointerType: "mouse" });
    expect(button.getAttribute("aria-expanded")).toBe("true");

    fireEvent.pointerLeave(wrapper!, { pointerType: "mouse" });
    act(() => vi.advanceTimersByTime(100));
    expect(button.getAttribute("aria-expanded")).toBe("true");

    const note = screen.getByRole("region", { name: "Badge eligibility note" });
    fireEvent.pointerEnter(note, { pointerType: "mouse" });
    act(() => vi.advanceTimersByTime(250));
    expect(button.getAttribute("aria-expanded")).toBe("true");

    fireEvent.pointerLeave(note, { pointerType: "mouse" });
    act(() => vi.advanceTimersByTime(250));
    expect(button.getAttribute("aria-expanded")).toBe("false");
  });
});
