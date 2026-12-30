"use client";

import { useEffect, useRef, useState } from "react";
import Link from "next/link";
import { ArrowUpRight } from "lucide-react";
import { watchVisible } from "@/lib/visible-loop";
import { BrandOrbsOrbitCanvas } from "./brand-orbs-orbit-canvas";
import "../app/assembly-hero-experience.css";

const PRODUCT_TABS = [
  "Multi-Agent Collaboration",
  "Independent First Passes",
  "Structured Disagreement",
  "Evidence Gathering When Relevant",
  "Adversarial Challenge Rounds",
  "Heuristic Consensus",
  "Final Synthesis",
];

export function AssemblyHeroExperience() {
  const rootRef = useRef<HTMLDivElement>(null);
  const tabsRef = useRef<HTMLDivElement>(null);
  const [activeTab, setActiveTab] = useState(0);

  // Rotate the tabs only while they can be seen, and not when the user requests reduced motion.
  // Manual tab selection remains available.
  useEffect(() => {
    const tabs = tabsRef.current;
    if (!tabs) return;
    const motionPreference = window.matchMedia("(prefers-reduced-motion: reduce)");
    let timer: ReturnType<typeof setInterval> | null = null;
    let isVisible = false;

    const syncRotation = () => {
      if (timer !== null) clearInterval(timer);
      timer = null;
      if (motionPreference.matches) return;
      if (isVisible) {
        timer = setInterval(() => {
          setActiveTab((prev) => (prev + 1) % PRODUCT_TABS.length);
        }, 2400);
      }
    };

    const stopWatching = watchVisible(tabs, (visible) => {
      isVisible = visible;
      syncRotation();
    });
    motionPreference.addEventListener("change", syncRotation);
    return () => {
      stopWatching();
      motionPreference.removeEventListener("change", syncRotation);
      if (timer !== null) clearInterval(timer);
    };
  }, []);

  // IntersectionObserver for reveal animation (.rv -> .revealed)
  useEffect(() => {
    const root = rootRef.current;
    if (!root || typeof IntersectionObserver === "undefined") return;

    const observer = new IntersectionObserver(
      (entries) => {
        entries.forEach((entry) => {
          if (entry.isIntersecting) {
            entry.target.classList.add("revealed");
          }
        });
      },
      { threshold: 0.05, rootMargin: "0px 0px -20px 0px" }
    );

    const revealElements = root.querySelectorAll(".rv");
    revealElements.forEach((el) => observer.observe(el));

    return () => {
      observer.disconnect();
    };
  }, []);

  return (
    <div ref={rootRef} className="assembly-nova-experience-root">
      {/* Main Multi-Section Content */}
      <div className="content-container">
        {/* Section 1: Intro */}
        <section id="intro" className="assembly-hero-section">
          <div className="section-stage">
            <div className="intro-bottom-left rv rv-del-3">
              <h1>
                <span className="intro-unleash">Local-First Multi-Agent AI Workspace</span>
                <span className="sr-only">: </span>
                <span className="headline-boxes">
                  <span className="hero-slogan-title">
                    <span className="headline-box machines">Let intelligence</span>{" "}
                    <span className="headline-plain-text">
                      challenge{" "}<br />
                      itself.
                    </span>
                  </span>
                </span>
              </h1>
              <div className="intro-desc">
                <p>
                  Assembly is a local-first multi-agent workspace. Agents make independent first attempts, compare results, challenge assumptions, and gather evidence when research is appropriate. A final synthesis includes sources and uncertainty where available.
                </p>
                <div className="intro-cta-wrapper">
                  <Link
                    href="/get-started"
                    className="assembly-hero-cta-btn"
                  >
                    <span>Set up the local workspace</span>
                    <ArrowUpRight className="size-4" />
                  </Link>
                </div>
              </div>
            </div>

            {/* Orbiting Models on Right (Scrolls up naturally with Section 1) */}
            <div className="intro-orbit-box" aria-hidden="true">
              <BrandOrbsOrbitCanvas />
            </div>
          </div>
        </section>

        {/* Section 2: Product — Centered Multi-Agent Consensus */}
        <section id="how-it-works" className="assembly-hero-section">
          <div className="section-stage">
            <div ref={tabsRef} className="product-carousel-wrap rv rv-del-1">
              <div
                className="product-carousel-strip"
                style={{ transform: `translateX(-${activeTab * 336}px)` }}
              >
                {PRODUCT_TABS.map((tab, idx) => (
                  <button
                    key={tab}
                    type="button"
                    onClick={() => setActiveTab(idx)}
                    className={`carousel-tab ${idx === activeTab ? "active" : ""}`}
                    aria-pressed={idx === activeTab}
                  >
                    <span>{tab}</span>
                  </button>
                ))}
              </div>
            </div>

            <div className="product-headline rv rv-del-2">
              <div className="gateway-box">How Assembly Works</div>
              <h2 className="product-title">Multi-Agent Consensus</h2>
              <div className="product-desc">
                <p>
                  Choose a 3, 5, 10, or 15-minute time budget. Assembly forms a temporary team from the providers and model families available to your configuration. Solver agents make an independent first pass before reviewing peer contributions; this reduces early anchoring but does not eliminate shared biases or guarantee independent perspectives.
                </p>
                <p>
                  The implemented roles are Solver, Researcher, Critic, and Synthesizer. The Solver works on the problem, the Researcher gathers evidence when a research pass is appropriate, the Critic challenges assumptions and weaknesses, and the Synthesizer combines the team&apos;s outputs. Model-family diversity depends on configured models and availability.
                </p>
                <p>
                  When research is run, the search router tries available sources and can return no results. The consensus engine evaluates agreement, confidence, evidence quality, contradictions, and new information using a heuristic score. An adversarial challenge round may be used to test early agreement; neither research nor the score guarantees factual correctness.
                </p>
                <p>
                  The Synthesizer combines the team&apos;s work into a final response with sources, disagreements, and uncertainty notes where those are available. The result is a reasoned draft to review, not a definitive or audit-certified answer.
                </p>
              </div>
            </div>
          </div>
        </section>

        {/* Section 3: Our Approach */}
        <section id="reviews" className="assembly-hero-section">
          <div className="section-stage">
            <div className="reviews-header-strip rv rv-del-1">
              <span className="tstmnl-badge">OUR APPROACH</span>
              <div className="tstmnl-avatar">
                {/* Multi-agent connected nodes icon */}
                <svg width="44" height="44" viewBox="0 0 44 44" fill="none">
                  <circle cx="14" cy="16" r="3.5" fill="#ff8a3d" />
                  <circle cx="30" cy="16" r="3.5" fill="#ff3d8b" />
                  <circle cx="22" cy="29" r="4" fill="#f0ede6" />
                  <line x1="14" y1="16" x2="22" y2="29" stroke="rgba(255,255,255,0.3)" strokeWidth="1.2" />
                  <line x1="30" y1="16" x2="22" y2="29" stroke="rgba(255,255,255,0.3)" strokeWidth="1.2" />
                  <line
                    x1="14"
                    y1="16"
                    x2="30"
                    y2="16"
                    stroke="rgba(255,255,255,0.2)"
                    strokeWidth="1.2"
                    strokeDasharray="2 2"
                  />
                </svg>
              </div>
              <div className="tstmnl-name-group">
                <span className="tstmnl-name">Cognitive Diversity</span>
                <span className="tstmnl-role">Cross-Model Verification</span>
              </div>
            </div>

            <div className="review-quote-wrap rv rv-del-2">
              <div className="review-quote">
                “Multi-agent orchestration that replaces single-model blind spots with rigorous cross-examination.”
              </div>
              <p className="approach-body">
                Assembly coordinates a temporary team of agents. Solvers make independent first attempts, after which agents compare positions and
                evidence, identify disagreements, and challenge assumptions.
              </p>
              <p className="approach-body">
                The Critic looks for weak reasoning and unsupported assumptions. Research may gather external evidence when the plan calls for it and providers respond;
                an adversarial challenge can test early agreement. The Synthesizer presents a response with sources and uncertainty where available.
              </p>
            </div>

            <div className="reviews-right rv rv-del-3">
              <div className="reviews-right-tag">Model-family diversity</div>
              <p className="reviews-right-desc">
                <strong>Different model families:</strong> Comparing models from multiple families can surface different perspectives. It does not guarantee independent reasoning or remove shared training-data and design biases.
              </p>
              <p className="reviews-right-desc">
                <strong>Adversarial challenge:</strong> When the orchestration rules identify early agreement worth testing, a Critic can challenge the current position and ask agents to defend or revise it.
              </p>
            </div>
          </div>
        </section>
      </div>
    </div>
  );
}
