"use client";

import { useEffect, useRef, useState, useCallback } from "react";
import Link from "next/link";
import { usePathname } from "next/navigation";
import { BrandOrbMark } from "@/components/brand-orb-mark";
import { ASSEMBLY_REPOSITORY } from "@/lib/public-site";
import { ArrowUpRight, Menu, Star, X } from "lucide-react";

function GitHubIcon({ className }: { className?: string }) {
  return (
    <svg
      viewBox="0 0 24 24"
      fill="currentColor"
      aria-hidden="true"
      className={className}
    >
      <path d="M12 2C6.477 2 2 6.484 2 12.017c0 4.425 2.865 8.18 6.839 9.504.5.092.682-.217.682-.483 0-.237-.008-.868-.013-1.703-2.782.605-3.369-1.343-3.369-1.343-.454-1.158-1.11-1.466-1.11-1.466-.908-.62.069-.608.069-.608 1.003.07 1.53 1.032 1.53 1.032.892 1.53 2.341 1.088 2.91.832.092-.647.35-1.088.636-1.338-2.22-.253-4.555-1.113-4.555-4.951 0-1.093.39-1.988 1.029-2.688-.103-.253-.446-1.272.098-2.65 0 0 .84-.27 2.75 1.026A9.564 9.564 0 0 1 12 6.844a9.59 9.59 0 0 1 2.504.337c1.909-1.296 2.747-1.027 2.747-1.027.546 1.379.202 2.398.1 2.651.64.7 1.028 1.595 1.028 2.688 0 3.848-2.339 4.695-4.566 4.943.359.309.678.92.678 1.855 0 1.338-.012 2.419-.012 2.747 0 .268.18.58.688.482A10.019 10.019 0 0 0 22 12.017C22 6.484 17.522 2 12 2Z" />
    </svg>
  );
}

export function LandingHeader() {
  const pathname = usePathname();
  const isHome = pathname === "/";
  const [isScrolled, setIsScrolled] = useState(false);
  const [mobileMenuOpen, setMobileMenuOpen] = useState(false);
  const isHeaderSolid = !isHome || isScrolled;
  const isDarkHeader = isHeaderSolid || mobileMenuOpen;
  const headerRef = useRef<HTMLElement>(null);

  // Close mobile menu on Escape key
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") setMobileMenuOpen(false);
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, []);

  // Smooth scroll helper for section links
  const scrollToSection = useCallback((sectionId: string) => {
    const el = document.getElementById(sectionId);
    if (el) {
      el.scrollIntoView({ behavior: "smooth", block: "start" });
    }
  }, []);

  const handleNavClick = (sectionId: string, e: React.MouseEvent) => {
    if (e.metaKey || e.ctrlKey || e.shiftKey || e.altKey) return;
    if (isHome) {
      e.preventDefault();
      scrollToSection(sectionId);
      if (typeof window !== "undefined") {
        window.history.pushState(null, "", `/#${sectionId}`);
      }
    }
  };

  // When on home page and arrived with or switched to a hash, scroll to that section
  useEffect(() => {
    if (typeof window === "undefined" || !isHome) return;

    let timerId: ReturnType<typeof setTimeout> | null = null;
    const handleHash = () => {
      const hash = window.location.hash.replace("#", "");
      if (hash) {
        if (timerId) clearTimeout(timerId);
        timerId = setTimeout(() => {
          scrollToSection(hash);
        }, 150);
      }
    };

    handleHash();
    window.addEventListener("hashchange", handleHash);
    return () => {
      if (timerId) clearTimeout(timerId);
      window.removeEventListener("hashchange", handleHash);
    };
  }, [isHome, scrollToSection]);

  // Scroll detection for homepage header appearance
  useEffect(() => {
    if (!isHome) return;

    const scrollContainer =
      headerRef.current?.closest(".overflow-y-auto") ||
      document.querySelector(".assembly-app-shell .overflow-y-auto") ||
      document.querySelector(".overflow-y-auto");

    const getScrollTop = () => {
      if (scrollContainer && "scrollTop" in scrollContainer) {
        return (scrollContainer as HTMLElement).scrollTop;
      }
      return window.scrollY || document.documentElement.scrollTop || document.body.scrollTop || 0;
    };

    const updateScroll = () => {
      const top = getScrollTop();
      setIsScrolled(top > 80);
    };

    // Initial check
    updateScroll();

    if (scrollContainer) {
      scrollContainer.addEventListener("scroll", updateScroll, { passive: true });
    }
    window.addEventListener("scroll", updateScroll, { passive: true });

    return () => {
      if (scrollContainer) {
        scrollContainer.removeEventListener("scroll", updateScroll);
      }
      window.removeEventListener("scroll", updateScroll);
    };
  }, [isHome]);

  return (
    <header
      ref={headerRef}
      className={`assembly-landing-header ${isHeaderSolid ? "is-scrolled" : "is-top"}`}
      aria-label="Site header"
    >
      <Link
        href="/"
        className="assembly-wordmark"
        aria-label="Assembly home"
        onClick={() => {
          const scrollContainers = document.querySelectorAll(".overflow-y-auto");
          scrollContainers.forEach((el) => {
            el.scrollTo({ top: 0, behavior: "smooth" });
          });
          if (typeof window !== "undefined") {
            window.scrollTo({ top: 0, behavior: "smooth" });
          }
        }}
      >
        <BrandOrbMark /><span>ssembly</span>
      </Link>

      <nav
        className="assembly-landing-links"
        aria-label="Main navigation"
        aria-hidden={!isHeaderSolid}
      >
        <Link
          href="/#how-it-works"
          onClick={(e) => handleNavClick("how-it-works", e)}
          tabIndex={isHeaderSolid ? 0 : -1}
        >
          How it works
        </Link>
        <Link
          href="/science"
          className={pathname === "/science" ? "is-active" : undefined}
          tabIndex={isHeaderSolid ? 0 : -1}
        >
          Idea
        </Link>
        <Link
          href="/contributors"
          className={pathname === "/contributors" ? "is-active" : undefined}
          tabIndex={isHeaderSolid ? 0 : -1}
        >
          Contributors
        </Link>
        <Link
          href="/#your-control"
          onClick={(e) => handleNavClick("your-control", e)}
          tabIndex={isHeaderSolid ? 0 : -1}
        >
          Your control
        </Link>
        <Link
          href="/#faq"
          onClick={(e) => handleNavClick("faq", e)}
          tabIndex={isHeaderSolid ? 0 : -1}
        >
          FAQ
        </Link>
      </nav>

      <div className="assembly-landing-actions hidden sm:flex">
        {isHome && (
          <a
            href={ASSEMBLY_REPOSITORY}
            target="_blank"
            rel="noopener noreferrer"
            className="assembly-nav-github-cta"
            aria-label="Star Assembly on GitHub (opens in a new tab)"
            tabIndex={isHeaderSolid ? 0 : -1}
          >
            <GitHubIcon className="size-4 shrink-0" />
            <span>Star on GitHub</span>
            <Star className="size-3.5 shrink-0 text-[#eaa221]" aria-hidden="true" />
          </a>
        )}
        {!isHome && (
          <Link
            href="/get-started"
            className="assembly-nav-cta"
            tabIndex={0}
          >
            Start an investigation
            <ArrowUpRight className="size-4" />
          </Link>
        )}
      </div>

      {/* Mobile Hamburger Button */}
      <button
        type="button"
        className={`sm:hidden inline-flex items-center justify-center p-2 rounded-lg transition ${
          isDarkHeader
            ? "text-white/85 hover:text-white hover:bg-white/10"
            : "text-black/85 hover:text-black hover:bg-black/10"
        }`}
        onClick={() => setMobileMenuOpen((prev) => !prev)}
        aria-label={mobileMenuOpen ? "Close navigation menu" : "Open navigation menu"}
        aria-expanded={mobileMenuOpen}
        aria-controls="mobile-nav-menu"
      >
        {mobileMenuOpen ? <X className="size-6" /> : <Menu className="size-6" />}
      </button>

      {/* Mobile Dropdown Navigation Menu */}
      {mobileMenuOpen && (
        <div
          id="mobile-nav-menu"
          className="sm:hidden absolute top-full left-0 right-0 max-h-[calc(100dvh-56px)] overflow-y-auto border-b border-white/10 bg-[#0b0c0e]/95 backdrop-blur-2xl shadow-2xl z-50 text-white"
        >
          <nav className="flex flex-col divide-y divide-white/10 text-base font-medium" aria-label="Mobile navigation">
            <Link
              href="/#how-it-works"
              className="w-full px-6 py-3.5 text-center block text-white/90 transition hover:text-[#eaa221] hover:bg-white/[0.04]"
              onClick={(e) => {
                setMobileMenuOpen(false);
                handleNavClick("how-it-works", e);
              }}
            >
              How it works
            </Link>
            <Link
              href="/science"
              className={`w-full px-6 py-3.5 text-center block transition hover:text-[#eaa221] hover:bg-white/[0.04] ${
                pathname === "/science" ? "text-[#eaa221]" : "text-white/90"
              }`}
              onClick={() => setMobileMenuOpen(false)}
            >
              Idea
            </Link>
            <Link
              href="/contributors"
              className={`w-full px-6 py-3.5 text-center block transition hover:text-[#eaa221] hover:bg-white/[0.04] ${
                pathname === "/contributors" ? "text-[#eaa221]" : "text-white/90"
              }`}
              onClick={() => setMobileMenuOpen(false)}
            >
              Contributors
            </Link>
            <Link
              href="/#your-control"
              className="w-full px-6 py-3.5 text-center block text-white/90 transition hover:text-[#eaa221] hover:bg-white/[0.04]"
              onClick={(e) => {
                setMobileMenuOpen(false);
                handleNavClick("your-control", e);
              }}
            >
              Your control
            </Link>
            <Link
              href="/#faq"
              className="w-full px-6 py-3.5 text-center block text-white/90 transition hover:text-[#eaa221] hover:bg-white/[0.04]"
              onClick={(e) => {
                setMobileMenuOpen(false);
                handleNavClick("faq", e);
              }}
            >
              FAQ
            </Link>
            {isHome && (
              <a
                href={ASSEMBLY_REPOSITORY}
                target="_blank"
                rel="noopener noreferrer"
                className="w-full px-6 py-3.5 flex items-center justify-center gap-2 text-white/90 transition hover:text-[#eaa221] hover:bg-white/[0.04] active:bg-white/[0.08] focus-visible:outline-2 focus-visible:outline-offset-[-2px] focus-visible:outline-[#eaa221]"
                aria-label="Star Assembly on GitHub (opens in a new tab)"
                onClick={() => setMobileMenuOpen(false)}
              >
                <GitHubIcon className="size-4 shrink-0" />
                <span>Star on GitHub</span>
                <Star className="size-3.5 shrink-0 text-[#eaa221]" aria-hidden="true" />
              </a>
            )}
          </nav>
        </div>
      )}
    </header>
  );
}
