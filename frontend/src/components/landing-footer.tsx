"use client";

import Link from "next/link";
import { BrandOrbMark } from "@/components/brand-orb-mark";
import { ArrowUpRight } from "lucide-react";
import { ASSEMBLY_REPOSITORY } from "@/lib/public-site";

export function LandingFooter() {
  const scrollToTop = () => {
    if (typeof document === "undefined") return;
    const scrollContainers = document.querySelectorAll(".overflow-y-auto");
    scrollContainers.forEach((el) => {
      el.scrollTo({ top: 0, behavior: "smooth" });
    });
    if (typeof window !== "undefined") {
      window.scrollTo({ top: 0, behavior: "smooth" });
    }
  };

  return (
    <footer className="assembly-rich-footer" aria-label="Assembly footer">
      <div className="assembly-rich-footer-inner">
        {/* Top 4-Column Grid */}
        <div className="assembly-rich-footer-grid">
          {/* Column 1: Brand & Philosophy */}
          <div className="assembly-rich-footer-brand-col">
            <Link href="/" className="assembly-wordmark" aria-label="Assembly Home" onClick={scrollToTop}>
              <BrandOrbMark className="assembly-wordmark-mark--header" /><span>ssembly</span>
            </Link>
            <p className="assembly-rich-footer-desc">
              A local-first workspace for independent first passes, structured challenge, and final synthesis with sources where available.
            </p>
            <div className="assembly-rich-footer-maintainer">
              <span>Creator &amp; Lead Maintainer</span>
              <a
                href="https://www.anubhab.xyz"
                target="_blank"
                rel="noopener noreferrer"
                aria-label="Visit Anubhab Das's portfolio"
              >
                Anubhab Das
                <ArrowUpRight className="size-3" aria-hidden="true" />
              </a>
            </div>
            <div className="assembly-rich-footer-maintainer">
              <span>Maintainer</span>
              <a
                href="https://portfolio-blue-five-15.vercel.app/"
                target="_blank"
                rel="noopener noreferrer"
                aria-label="Visit Piyush Barua's portfolio"
              >
                Piyush Barua
                <ArrowUpRight className="size-3" aria-hidden="true" />
              </a>
            </div>
            <div className="assembly-rich-footer-maintainer">
              <span>Maintainer</span>
              <a
                href="https://shraoshi-2006.github.io/pp/"
                target="_blank"
                rel="noopener noreferrer"
                aria-label="Visit Shraoshi Basak's portfolio"
              >
                Shraoshi Basak
                <ArrowUpRight className="size-3" aria-hidden="true" />
              </a>
              <a
                href="https://github.com/shraoshi-2006"
                target="_blank"
                rel="noopener noreferrer"
                aria-label="Visit Shraoshi Basak's GitHub profile"
              >
                GitHub profile
                <ArrowUpRight className="size-3" aria-hidden="true" />
              </a>
            </div>
          </div>

          {/* Column 2: Product */}
          <div className="assembly-rich-footer-nav-col">
            <h4 className="assembly-rich-footer-heading">Product</h4>
            <ul className="assembly-rich-footer-list">
              <li>
                <Link href="/get-started" className="assembly-rich-footer-link assembly-rich-footer-link--cta">
                  <span>Set up the local workspace</span>
                  <ArrowUpRight className="size-3.5" aria-hidden="true" />
                </Link>
              </li>
              <li>
                <Link href="/#how-it-works" className="assembly-rich-footer-link">
                  How it works
                </Link>
              </li>
              <li>
                <Link href="/#your-control" className="assembly-rich-footer-link">
                  Your control
                </Link>
              </li>
              <li>
                <Link href="/#get-started" className="assembly-rich-footer-link">
                  Intro animation
                </Link>
              </li>
              <li>
                <Link href="/#faq" className="assembly-rich-footer-link">
                  FAQ &amp; Guide
                </Link>
              </li>
              <li>
                <Link href="/contributors" className="assembly-rich-footer-link">
                  Contributors
                </Link>
              </li>
              <li>
                <a
                  href={ASSEMBLY_REPOSITORY}
                  target="_blank"
                  rel="noopener noreferrer"
                  className="assembly-rich-footer-link"
                >
                  GitHub repository
                  <ArrowUpRight className="size-3" aria-hidden="true" />
                </a>
              </li>
            </ul>
          </div>

          {/* Column 3: Architecture */}
          <div className="assembly-rich-footer-nav-col">
            <h4 className="assembly-rich-footer-heading">Architecture</h4>
            <ul className="assembly-rich-footer-list">
              <li>
                <Link href="/#how-it-works" className="assembly-rich-footer-link">
                  Consensus Engine
                </Link>
              </li>
              <li>
                <Link href="/#your-control" className="assembly-rich-footer-link">
                  2 families minimum · 3 recommended
                </Link>
              </li>
              <li>
                <Link href="/get-started" className="assembly-rich-footer-link">
                  Model Router &amp; Limits
                </Link>
              </li>
              <li>
                <Link href="/privacy" className="assembly-rich-footer-link">
                  Browser Key Storage
                </Link>
              </li>
            </ul>
          </div>

          {/* Column 4: Trust & Legal */}
          <div className="assembly-rich-footer-nav-col">
            <h4 className="assembly-rich-footer-heading">Trust &amp; Legal</h4>
            <ul className="assembly-rich-footer-list">
              <li>
                <Link href="/privacy" className="assembly-rich-footer-link">
                  Privacy Policy
                </Link>
              </li>
              <li>
                <Link href="/terms" className="assembly-rich-footer-link">
                  Terms of Service
                </Link>
              </li>
              <li>
                <Link href="/cookies" className="assembly-rich-footer-link">
                  Cookie Policy
                </Link>
              </li>
              <li>
                <Link href="/get-started" className="assembly-rich-footer-link">
                  Key Management
                </Link>
              </li>
            </ul>
          </div>
        </div>

        {/* Bottom Bar */}
        <div className="assembly-rich-footer-bottom">
          <div className="assembly-rich-footer-bottom-copy">
            <span>© 2026 Assembly. All rights reserved.</span>
          </div>
        </div>
      </div>
    </footer>
  );
}

