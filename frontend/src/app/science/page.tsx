"use client";

import { useEffect, useState } from "react";
import { LandingHeader } from "@/components/landing-header";
import { LandingFooter } from "@/components/landing-footer";
import { Calendar, BookmarkCheck } from "lucide-react";
import "./science.css";

const ROTATING_WORDS = ["research", "papers", "articles"];

const PUBLISHED_RESEARCH = [
  {
    image: "/papers/paper-1-weber.png",
    date: "First published 7 Nov 2024 · Journal issue 2025",
    category: "AI platform orchestration",
    title: "Orchestration Logics for Artificial Intelligence Platforms: From Raw Data to Industry-Specific Applications",
    desc: "A qualitative study of AI-platform orchestration in medical imaging. It examines how platform structures connect data, actors, and industry-specific applications; it is not an evaluation of LLM debate or a claim that multi-agent answers are more accurate.",
    source: "Michael Weber, Andreas Hein, Jörg Weking, and Helmut Krcmar",
    venue: "Information Systems Journal, 35(3), 2025",
    url: "https://doi.org/10.1111/isj.12567",
  },
  {
    image: "/papers/paper-3-agentverse.png",
    date: "Preprint 21 Aug 2023 · ICLR 2024",
    category: "Multi-agent collaboration",
    title: "AgentVerse: Facilitating Multi-Agent Collaboration and Exploring Emergent Behaviors",
    desc: "Introduces a framework for configuring multi-agent environments and studies collaborative agent behavior on the tasks evaluated in the paper. Its results describe those experiments, not a general guarantee of improved correctness.",
    source: "Weize Chen, Yusheng Su, Jingwei Zuo, Cheng Yang, Chenfei Yuan, Chi-Min Chan, Heyang Yu, Yaxi Lu, Yi-Hsin Hung, Chen Qian, Yujia Qin, Xin Cong, Ruobing Xie, Zhiyuan Liu, Maosong Sun, and Jie Zhou",
    venue: "International Conference on Learning Representations (ICLR), 2024",
    url: "https://arxiv.org/abs/2308.10848",
  },
  {
    image: "/papers/paper-4-autogen.png",
    date: "Preprint 16 Aug 2023 · COLM 2024",
    category: "Agent conversation",
    title: "AutoGen: Enabling Next-Gen LLM Applications via Multi-Agent Conversation",
    desc: "Presents a framework for applications built from conversable agents, including tool use and multi-agent interaction. The paper describes a programming framework and evaluated examples; it does not establish that agent conversation removes hallucinations.",
    source: "Qingyun Wu, Gagan Bansal, Jieyu Zhang, Yiran Wu, Beibin Li, Erkang (Eric) Zhu, Li Jiang, Xiaoyun Zhang, Shaokun Zhang, Jiale Liu, Ahmed Awadallah, Ryen W. White, Doug Burger, and Chi Wang",
    venue: "First Conference on Language Modeling (COLM), 2024",
    url: "https://arxiv.org/abs/2308.08155",
  },
  {
    image: "/papers/paper-5-neurips.png",
    date: "Preprint 26 May 2025 · NeurIPS 2025",
    category: "Adaptive orchestration",
    title: "Multi-Agent Collaboration via Evolving Orchestration",
    desc: "Studies evolving orchestration strategies for multi-agent collaboration and reports results on the paper's evaluated tasks. Its findings should be read within those experimental settings, not as proof that every multi-agent workflow outperforms a single model.",
    source: "Yufan Dang, Chen Qian, Xueheng Luo, Jingru Fan, Zihao Xie, Ruijie Shi, Weize Chen, Cheng Yang, Xiaoyin Che, Ye Tian, Xuantang Xiong, Lei Han, Zhiyuan Liu, and Maosong Sun",
    venue: "Advances in Neural Information Processing Systems (NeurIPS), 2025",
    url: "https://proceedings.neurips.cc/paper_files/paper/2025/hash/f1320d2e2842169c6fc89dcbd80e94d0-Abstract-Conference.html",
  },
  {
    image: "/papers/paper-6-metagpt.png",
    date: "Preprint 1 Aug 2023 · ICLR 2024",
    category: "Role-based agent workflows",
    title: "MetaGPT: Meta Programming for A Multi-Agent Collaborative Framework",
    desc: "Proposes role-based agent collaboration organized around standardized operating procedures and structured intermediate outputs. It is a software-agent framework paper; it does not mean Assembly currently provides a dedicated coding mode or shared code artifacts.",
    source: "Sirui Hong, Mingchen Zhuge, Jonathan Chen, Xiawu Zheng, Yuheng Cheng, Jinlin Wang, Ceyao Zhang, Zili Wang, Steven Ka Shing Yau, Zijuan Lin, Liyang Zhou, Chenyu Ran, Lingfeng Xiao, Chenglin Wu, and Jürgen Schmidhuber",
    venue: "International Conference on Learning Representations (ICLR), 2024",
    url: "https://arxiv.org/abs/2308.00352",
  },
];

export default function SciencePage() {
  const [index, setIndex] = useState(0);
  const [phase, setPhase] = useState<"idle" | "exiting" | "entering">("idle");

  useEffect(() => {
    let enterTimeout: ReturnType<typeof setTimeout>;
    let switchTimeout: ReturnType<typeof setTimeout>;

    const interval = setInterval(() => {
      // 1. Current word slides up & fades out
      setPhase("exiting");

      switchTimeout = setTimeout(() => {
        // 2. Switch word and position below
        setIndex((prev) => (prev + 1) % ROTATING_WORDS.length);
        setPhase("entering");

        // 3. Glide up into center position
        enterTimeout = setTimeout(() => {
          setPhase("idle");
        }, 40);
      }, 350);
    }, 2800);

    return () => {
      clearInterval(interval);
      clearTimeout(switchTimeout);
      clearTimeout(enterTimeout);
    };
  }, []);

  const currentWord = ROTATING_WORDS[index];

  return (
    <div className="assembly-science-page">
      <LandingHeader />

      {/* Top Hero Stage in Pure Pitch Black */}
      <div className="assembly-science-hero-stage">
        <div className="assembly-science-container">
          <header className="assembly-science-hero">
            <h1>
              The Idea Behind <em>Assembly</em>
            </h1>
            <p className="assembly-science-lead">
              Discover how intelligent agents collaborate, challenge ideas, and combine their
              reasoning to transform complex questions into meaningful insights.
            </p>
          </header>
        </div>
      </div>

      {/* Research Papers Stage on Marigold Yellow Background */}
      <div className="assembly-science-yellow-stage">
        <div className="assembly-science-container">
          <header className="assembly-science-yellow-header">
            <h2>
              What published{" "}
              <span className="assembly-science-rotator-wrap">
                <em
                  className={`assembly-science-rotating-word ${
                    phase === "exiting"
                      ? "is-exiting"
                      : phase === "entering"
                      ? "is-entering"
                      : "is-idle"
                  }`}
                >
                  {currentWord}
                </em>
              </span>{" "}
              show.
            </h2>
            <p className="assembly-science-yellow-subhead">
              These papers study agent collaboration and AI-platform orchestration in their own experimental settings. They provide context for ideas Assembly explores; they do not prove that Assembly is more accurate or that multi-agent systems always outperform single models.
            </p>
          </header>

          <section className="assembly-research-grid" aria-label="Published Academic Research">
            {PUBLISHED_RESEARCH.map((paper) => (
              <article key={paper.url} className="assembly-press-card">
                <div className="assembly-press-thumb-wrap">
                  {/* eslint-disable-next-line @next/next/no-img-element */}
                  <img
                    src={paper.image}
                    alt={paper.title}
                    className="assembly-press-thumb"
                    loading="lazy"
                  />
                </div>

                <div className="assembly-press-body">
                  <div className="assembly-press-meta">
                    <span className="assembly-press-date">
                      <Calendar className="size-3.5" />
                      {paper.date}
                    </span>
                    <span className="assembly-press-bullet">&bull;</span>
                    <span className="assembly-press-category">
                      <BookmarkCheck className="size-3.5 text-[#eaa221]" />
                      {paper.category}
                    </span>
                  </div>

                  <h2 className="assembly-press-title">{paper.title}</h2>
                  <p className="assembly-press-desc">{paper.desc}</p>

                  <div className="assembly-press-footer">
                    <span className="assembly-press-source">{paper.source}</span>
                    <a
                      href={paper.url}
                      target="_blank"
                      rel="noopener noreferrer"
                      className="assembly-press-link"
                    >
                      Read the study &rarr;
                    </a>
                  </div>
                </div>
              </article>
            ))}
          </section>
        </div>
      </div>

      {/* Downward Curve Transition Divider (at exact spot shown in Image 3) */}
      <div className="assembly-science-curve-divider" aria-hidden="true">
        <svg viewBox="0 0 1440 90" preserveAspectRatio="none">
          <path d="M 0,0 Q 720,90 1440,0 L 1440,0 L 0,0 Z" fill="#eaa221" />
        </svg>
      </div>

      {/* Bottom Stage in Pure Pitch Black (2-Column Editorial Side-by-Side, No Boxed Cards) */}
      <div className="assembly-science-black-stage">
        <div className="assembly-science-container assembly-science-editorial-wrap">
          <div className="assembly-science-editorial-grid">
            <article className="assembly-science-editorial-col">
              <span className="assembly-science-eyebrow">The Epistemic Problem</span>
              <h2>Why Single Models Fail at Hard Reasoning</h2>
              <p className="assembly-science-subhead">
                Architectural homogeneity creates convincing illusions of correctness.
              </p>
              <p className="assembly-science-body">
                A single model can produce a fluent answer with an unsupported claim or a missed counterargument. Asking it to review its own output may help in some cases, but it does not provide an independent check. Different models can also share training data, assumptions, and failure modes.
              </p>
            </article>

            <article className="assembly-science-editorial-col">
              <span className="assembly-science-eyebrow">Cross-Architecture Dialectic</span>
              <h2>The Power of Cross-Family Critique</h2>
              <p className="assembly-science-subhead">
                Comparison can surface disagreements, but it does not guarantee truth.
              </p>
              <p className="assembly-science-body">
                Assembly&apos;s Solver agents make independent first attempts, then the team compares positions and evidence. A Critic challenges assumptions and weaknesses; research may gather external sources when appropriate and available. The consensus score is heuristic, based on agreement, confidence, evidence quality, contradictions, and new information. Model-family diversity does not remove shared biases, and there is no entropy-based correctness score.
              </p>
            </article>
          </div>
        </div>

        <LandingFooter />
      </div>
    </div>
  );
}
