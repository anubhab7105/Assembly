"use client"

import React, { useState } from "react"
import type { Element, Root } from "hast"
import ReactMarkdown from "react-markdown"
import remarkGfm from "remark-gfm"
import remarkMath from "remark-math"
import rehypeKatex from "rehype-katex"
import rehypeHighlight from "rehype-highlight"
import rehypeSanitize, { defaultSchema } from "rehype-sanitize"
import { Copy, Layers, ShieldAlert, Info, CheckCircle2, Link2 } from "lucide-react"
import { useToast } from "@/components/ui/toast"
import { useComfort } from "@/components/cinematic/comfort"
import { ExternalLink } from "@/components/external-link"
import { ExecutionState } from "@/hooks/use-execution"
import { summarizeEvidenceState, type ClaimAssessmentStatus } from "@/lib/events"
import "katex/dist/katex.min.css"
import "highlight.js/styles/github-dark.css"

// Keep Markdown rendering intentionally narrower than arbitrary HTML. KaTeX and
// highlight.js add generated markup before sanitization; allow only the classes,
// MathML elements, and inert SVG geometry those renderers need. KaTeX's inline
// styles are retained only on generated spans (raw HTML stays disabled).

function rehypeConvertRawHtmlToText() {
  return (tree: Root) => {
    const visit = (node: Root | Element): void => {
      for (let index = 0; index < node.children.length; index += 1) {
        const child = node.children[index] as unknown as { type: string; value?: string }
        if (child.type === "raw") {
          node.children[index] = { type: "text", value: child.value ?? "" }
        } else if (child.type === "element") {
          visit(node.children[index] as Element)
        }
      }
    }

    visit(tree)
  }
}

function rehypeNormalizeLinkProtocols() {
  const schemePattern = /^([a-z][a-z\d+.-]*):/i

  return (tree: Root) => {
    const visit = (node: Root | Element): void => {
      if (node.type === "element" && node.tagName === "a") {
        const href = node.properties.href
        if (typeof href === "string") {
          node.properties.href = href.replace(schemePattern, (_match, scheme: string) => `${scheme.toLowerCase()}:`)
        }
      }

      for (const child of node.children) {
        if (child.type === "element") visit(child)
      }
    }

    visit(tree)
  }
}

function rehypeAlignGfmFootnoteLinks() {
  return (tree: Root) => {
    const visit = (node: Root | Element): void => {
      if (node.type === "element" && node.tagName === "a") {
        const { dataFootnoteRef, dataFootnoteBackref, className, href } = node.properties
        const isFootnoteLink =
          dataFootnoteRef !== undefined ||
          dataFootnoteBackref !== undefined ||
          (Array.isArray(className) && className.includes("data-footnote-backref"))
        if (
          isFootnoteLink &&
          typeof href === "string" &&
          href.startsWith("#user-content-")
        ) {
          node.properties.href = `#user-content-${href.slice(1)}`
        }
      }

      for (const child of node.children) {
        if (child.type === "element") visit(child)
      }
    }

    visit(tree)
  }
}

const markdownSanitizeSchema = {
  ...defaultSchema,
  tagNames: [
    ...(defaultSchema.tagNames ?? []),
    "math", "semantics", "mrow", "mi", "mn", "mo", "mtext", "mspace",
    "msup", "msub", "msubsup", "mfrac", "msqrt", "mroot", "mover",
    "munder", "munderover", "mstyle", "merror", "mpadded", "mphantom",
    "mfenced", "menclose", "mmultiscripts", "mprescripts", "none",
    "mtable", "mlabeledtr", "mtr", "mtd", "maction", "annotation",
    "svg", "path", "line",
  ],
  attributes: {
    ...defaultSchema.attributes,
    code: [["className", "hljs", /^language-[a-z0-9_-]+$/]],
    div: [
      ...(defaultSchema.attributes?.div ?? []),
      ["className", "katex-display"],
    ],
    span: [
      ...(defaultSchema.attributes?.span ?? []),
      // One className rule is deliberate: hast-util-sanitize evaluates
      // allowed class tokens against a single rule for this attribute.
      ["className", /^(?:hljs-[a-z0-9_-]+|frac-line|katex(?:-mathml|-html|-display|-sizing|-base|-strut)?|base|strut|mord|mop|mbin|mrel|mopen|mclose|mpunct|minner|mfrac|mroot|msup|msub|msubsup|mspace|sizing|reset-size[0-9]+|size[0-9]+|mstyle|mtight|vlist(?:-[tr][0-9]?)?|pstrut|text|mathrm|mathbf|mathit|mathnormal|mathbb|mathcal|mathfrak|mathscr|op-symbol|op-limits|accent|accentunder|delimcenter|delim-size[1-4]|nulldelimiter|stretchy|hide-tail|halfarrow|brace(?:-left|-right)?|enclosing|cancel|sout|underline|overline|col-align-[cl]|arraycolsep|cd|tag|eqn-num|rule|llap|rlap|vbox|ams(?:rm|bb|cal|frak|math)|main(?:rm|it|bf|bb|cal|frak|mi|mord|mop|mbin|mrel|mopen|mclose|mpunct|minner))$/],
      "style",
      "ariaHidden",
    ],
    math: ["xmlns", "display"],
    semantics: [],
    annotation: [["encoding", "application/x-tex"]],
    mi: ["mathvariant"],
    mstyle: ["mathvariant", "displaystyle", "scriptlevel"],
    mfenced: ["open", "close", "separators"],
    menclose: ["notation"],
    mpadded: ["width", "height", "depth", "lspace", "voffset"],
    mo: ["fence", "separator", "stretchy", "symmetric", "maxsize", "minsize", "lspace", "rspace", "form", "largeop", "movablelimits", "accent"],
    mspace: ["width", "height", "depth", "linebreak"],
    mfrac: ["linethickness"],
    mtable: ["columnalign", "rowspacing", "columnspacing"],
    mtd: ["columnspan", "rowspan", "rowalign", "columnalign"],
    svg: ["xmlns", "width", "height", "viewBox", "preserveAspectRatio", "role", "focusable"],
    path: ["d", "fill", "stroke", "strokeWidth", "transform"],
    line: ["x1", "y1", "x2", "y2", "strokeWidth"],
  },
  protocols: { ...defaultSchema.protocols, href: ["http", "https", "mailto"] },
}

interface FinalAnswerProps {
  state: ExecutionState
  runId?: string
  onCitationClick?: (sourceNumber: number) => void
}

export function sourceAnchorId(sourceNumber: number, runId?: string): string {
  if (!runId) return `source-${sourceNumber}`
  const safeRunId = runId.replace(/[^a-zA-Z0-9_-]/g, "_")
  return `source-${safeRunId}-${sourceNumber}`
}

function parseSourceHref(href?: string): number | null {
  if (!href) return null
  const match = href.match(/^#source-(?:.+-)?(\d+)$/)
  if (!match) return null
  const parsed = Number(match[1])
  return Number.isFinite(parsed) && parsed > 0 ? parsed : null
}

function hostFor(url: string): string {
  try {
    return new URL(url).hostname
  } catch {
    return url
  }
}

function stripTrailingEmptySourcesSection(markdown: string): string {
  const trimmed = markdown.trimEnd()
  const match = trimmed.match(
    /\n*(?:#{1,6}\s+Sources|\*\*Sources\*\*)\s*\n+\s*No external sources were used\.?\s*$/i,
  )
  if (!match || match.index === undefined) return trimmed.trim()
  const before = trimmed.slice(0, match.index)
  const fenceCount = (before.match(/^[ \t]*(?:```|~~~)/gm) ?? []).length
  if (fenceCount % 2 === 1) return trimmed.trim()
  return before.trim()
}

function splitAnswerContent(markdown: string): { body: string; attribution: string | null } {
  const trimmed = markdown.trim()
  if (!trimmed) return { body: "", attribution: null }

  const lines = trimmed.split(/\r?\n/)
  while (lines.length > 0 && lines[lines.length - 1].trim() === "") {
    lines.pop()
  }
  if (lines.length === 0) return { body: "", attribution: null }

  const candidate = lines[lines.length - 1].trim().replace(/^\*+|\*+$/g, "").trim()
  const normalizedCheck = candidate.replace(/^🤖\s*/, "")
  if (!/^This answer was assembled by /i.test(normalizedCheck)) {
    return { body: stripTrailingEmptySourcesSection(trimmed), attribution: null }
  }

  lines.pop()
  while (lines.length > 0 && lines[lines.length - 1].trim() === "") {
    lines.pop()
  }
  if (lines.length > 0 && /^---+$/.test(lines[lines.length - 1].trim())) {
    lines.pop()
  }

  return {
    body: stripTrailingEmptySourcesSection(lines.join("\n")),
    attribution: candidate,
  }
}

export function FinalAnswer({ state, runId, onCitationClick }: FinalAnswerProps) {
  const { toast } = useToast()
  const { settings } = useComfort()
  const [verificationOpen, setVerificationOpen] = useState(false)

  const handleCopy = async () => {
    if (!state.finalAnswer) return
    try {
      await navigator.clipboard.writeText(state.finalAnswer)
      toast({ title: "Copied to clipboard", description: "Markdown copied successfully." })
    } catch {
      toast({
        title: "Clipboard unavailable",
        description: "Your browser blocked clipboard access.",
        variant: "warning",
      })
    }
  }

  const confidenceColors = {
    High: "bg-success/20 text-success border-success/30",
    Moderate: "bg-warning/20 text-warning border-warning/30",
    Low: "bg-danger/20 text-danger border-danger/30",
    "Not assessed": "bg-muted/40 text-muted-foreground border-border",
  } as const
  // Missing data is not a confidence assessment. In particular, never turn a
  // legacy history record or incomplete backend event into a positive claim.
  const conf = state.confidence ?? "Not assessed"
  const confColor = confidenceColors[conf]

  const completed = state.status === "completed"
  const distinctFamilies = completed
    ? state.summary?.familyCount ?? null
    : new Set(state.team.map((agent) => agent.model_family)).size
  const resolvedCount = state.disagreements.filter((d) => d.resolved).length
  const teamCount = completed
    ? state.summary?.verification?.agents ?? state.summary?.agentCount ?? null
    : state.team.length
  const roundCount = completed
    ? state.summary?.verification?.rounds ?? state.summary?.debateRounds ?? null
    : state.round
  const resolvedDisagreementCount = completed
    ? state.summary?.resolvedDisagreementCount ??
      state.summary?.verification?.disagreements_resolved ??
      null
    : resolvedCount
  const evidenceSummary = summarizeEvidenceState(
    state.summary?.verification,
    state.claimAssessments,
    state.sources.length,
  )
  const claimAssessments = state.claimAssessments ?? []
  const assessmentStatusLabel = (status: ClaimAssessmentStatus): string => {
    switch (status) {
      case "supported":
        return "Supported"
      case "contradicted":
        return "Contradicted"
      case "insufficient_evidence":
        return "Insufficient evidence"
      default:
        return "Not assessed"
    }
  }
  const assessmentStatusClass = (status: ClaimAssessmentStatus): string => {
    switch (status) {
      case "supported":
        return "text-success"
      case "contradicted":
        return "text-danger"
      case "insufficient_evidence":
        return "text-warning"
      default:
        return "text-muted-foreground"
    }
  }

  const handleCitationNavigation = (
    event: React.MouseEvent<HTMLAnchorElement>,
    sourceNumber: number,
  ) => {
    event.preventDefault()
    if (onCitationClick) {
      onCitationClick(sourceNumber)
      return
    }
    const targetId = sourceAnchorId(sourceNumber, runId)
    document.getElementById(targetId)?.scrollIntoView({ behavior: "smooth", block: "nearest" })
  }

  const sourcesFirst = settings.sourcesFirst && state.sources.length > 0
  const { body: answerBody, attribution } = splitAnswerContent(state.finalAnswer || "")
  const sourceStrip = state.sources.length > 0 ? (
    <div className="cin-answer-sources" aria-label="Sources cited in this answer">
      {state.sources.map((source, index) => {
        const sourceNumber = index + 1
        return (
          <a
            key={source.id}
            href={`#${sourceAnchorId(sourceNumber, runId)}`}
            className="cin-answer-source"
            title={source.title || source.url}
            onClick={(e) => handleCitationNavigation(e, sourceNumber)}
          >
            <Link2 className="size-3.5" aria-hidden />
            [{sourceNumber}] {source.title || hostFor(source.url)}
          </a>
        )
      })}
    </div>
  ) : null

  return (
    <article id="final-answer" className="cin-window cin-answer-card assembly-answer-card">
      <header className="cin-answer-head">
        <div className="flex flex-wrap items-center gap-3">
            <button
              type="button"
              data-testid="confidence-label"
              data-confidence={state.confidence ?? "unknown"}
              aria-label={`Confidence assessment: ${conf}. ${verificationOpen ? "Hide" : "Show"} verification details`}
              aria-expanded={verificationOpen}
              aria-controls="final-answer-verification"
              onClick={() => setVerificationOpen(!verificationOpen)}
              className={`inline-flex items-center gap-1.5 rounded-full border px-2.5 py-1 text-xs font-semibold transition-colors hover:opacity-80 ${confColor}`}
            >
              Confidence: {conf}
              <Info className="ml-1 size-3" aria-hidden />
            </button>
            {state.degradedMode && (
              <span
                data-testid="degraded-warning"
                className="inline-flex items-center gap-1.5 rounded-full border border-warning/30 bg-warning/15 px-2.5 py-1 text-xs font-semibold text-warning"
              >
                <ShieldAlert className="size-3.5" aria-hidden />
                {(state.missingRoles?.length ?? 0) > 0
                  ? `Degraded (missing: ${(state.missingRoles ?? []).join(", ")})`
                  : "Degraded mode"}
              </span>
            )}
            {evidenceSummary.tone === "contradicted" && (
              <span
                data-testid="evidence-contradiction-chip"
                title={evidenceSummary.detail}
                className="inline-flex items-center gap-1.5 rounded-full border border-danger/30 bg-danger/15 px-2.5 py-1 text-xs font-semibold text-danger"
              >
                <ShieldAlert className="size-3.5" aria-hidden />
                {evidenceSummary.shortLabel}
              </span>
            )}
            <span className="cin-chip">
              <CheckCircle2 className="size-3.5" aria-hidden />
              {resolvedDisagreementCount === null
                ? "verification unavailable"
                : `${resolvedDisagreementCount} point${resolvedDisagreementCount === 1 ? "" : "s"} resolved`}
            </span>
        </div>
        <div className="cin-answer-head-actions ml-auto">
          <button
            type="button"
            className="inline-flex size-7 items-center justify-center rounded-md text-foreground/65 transition-colors hover:bg-white/[0.06] hover:text-foreground"
            onClick={() => void handleCopy()}
            aria-label="Copy answer"
            title="Copy answer"
          >
            <Copy className="size-3.5" aria-hidden />
          </button>
        </div>
      </header>

      {verificationOpen && (
        <div id="final-answer-verification" className="cin-verification">
          <div>
            <p>Team Size</p>
            <p>
              <Layers className="size-4 text-brand" aria-hidden />{" "}
              {teamCount === null ? "Unavailable" : `${teamCount} Agents`}
            </p>
          </div>
          <div>
            <p>Diversity</p>
            <p>{distinctFamilies === null ? "Unavailable" : `${distinctFamilies} Model Families`}</p>
          </div>
          <div>
            <p>Rounds</p>
            <p>{roundCount === null ? "Unavailable" : `${roundCount} Debate Rounds`}</p>
          </div>
          <div>
            <p>Conflicts Resolved</p>
            <p className="text-success">
              <CheckCircle2 className="size-4" aria-hidden />{" "}
              {resolvedDisagreementCount === null
                ? "Unavailable"
                : `${resolvedDisagreementCount} resolved`}
            </p>
          </div>
          <div data-testid="evidence-verification-summary">
            <p>Evidence Verification</p>
            <p
              className={
                evidenceSummary.tone === "contradicted"
                  ? "text-danger"
                  : evidenceSummary.tone === "supported"
                    ? "text-success"
                    : evidenceSummary.tone === "insufficient"
                      ? "text-warning"
                      : undefined
              }
            >
              {evidenceSummary.shortLabel}
            </p>
            <p className="mt-1 text-xs font-normal text-muted-foreground">
              {evidenceSummary.detail}
            </p>
          </div>
          {claimAssessments.length > 0 && (
            <div className="col-span-full border-t border-white/10 pt-3" data-testid="claim-assessments-list">
              <p className="mb-2">
                {evidenceSummary.totalAssessments > claimAssessments.length
                  ? `Claim Checks (showing ${claimAssessments.length} of ${evidenceSummary.totalAssessments})`
                  : `Claim Checks (${claimAssessments.length})`}
              </p>
              <ul className="space-y-1.5 text-xs">
                {claimAssessments.map((item, idx) => (
                  <li key={`${item.claim_id}-${item.source_id}-${idx}`} className="flex flex-wrap items-baseline gap-1.5">
                    <span className={`font-semibold ${assessmentStatusClass(item.status)}`}>
                      {assessmentStatusLabel(item.status)}
                    </span>
                    {item.corroborated && (
                      <span className="rounded bg-success/15 px-1.5 py-0.5 text-[10px] font-semibold text-success">
                        Corroborated
                      </span>
                    )}
                    {item.citation_number !== null && item.citation_number !== undefined && (
                      <span className="text-muted-foreground">[{item.citation_number}]</span>
                    )}
                    {item.claim && <span className="text-foreground">{item.claim}</span>}
                    {item.reason && <span className="text-muted-foreground">— {item.reason}</span>}
                  </li>
                ))}
              </ul>
            </div>
          )}
        </div>
      )}

      {sourcesFirst && (
        <div className="cin-answer-foot" style={{ marginTop: 20 }}>
          {sourceStrip}
        </div>
      )}

      <div className="cin-answer-body">
        {conf !== "High" && state.uncertaintyNote && (
          <div className="cin-uncertainty">
            <ShieldAlert className="mt-0.5 size-5 shrink-0" aria-hidden />
            <div>
              <h3>What we are unsure about</h3>
              <p>{state.uncertaintyNote}</p>
            </div>
          </div>
        )}

        <div className="assembly-answer-prose max-w-full min-w-0 overflow-x-auto">
          <ReactMarkdown
            remarkPlugins={[remarkGfm, remarkMath]}
            rehypePlugins={[
              rehypeKatex,
              rehypeHighlight,
              rehypeConvertRawHtmlToText,
              rehypeNormalizeLinkProtocols,
              [rehypeSanitize, markdownSanitizeSchema],
              rehypeAlignGfmFootnoteLinks,
            ]}
            components={{
              a: ({ ...props }) => {
                // Custom handler for inline citations like [1]
                if (props.href?.startsWith("#source-")) {
                  const sourceNumber = parseSourceHref(props.href)
                  const scopedHref = sourceNumber !== null
                    ? `#${sourceAnchorId(sourceNumber, runId)}`
                    : props.href
                  return (
                    <a
                      {...props}
                      href={scopedHref}
                      className="ml-1 inline-flex size-5 items-center justify-center rounded bg-brand/10 text-[10px] font-bold text-brand no-underline transition-colors hover:bg-brand hover:text-white"
                      onClick={(e) => {
                        if (sourceNumber !== null) {
                          handleCitationNavigation(e, sourceNumber)
                          return
                        }
                        e.preventDefault()
                        document.getElementById(props.href!.slice(1))?.scrollIntoView({ behavior: "smooth" })
                      }}
                    />
                  )
                }
                if (props.href?.startsWith("#")) {
                  return <a {...props} className="text-brand hover:underline" />
                }
                return <ExternalLink {...props} className="text-brand hover:underline" />
              },
            }}
          >
            {answerBody}
          </ReactMarkdown>
        </div>

        {attribution && <p className="cin-answer-attribution">{attribution}</p>}
      </div>

      {!sourcesFirst && sourceStrip && (
        <footer className="cin-answer-foot">
          {sourceStrip}
        </footer>
      )}
    </article>
  )
}
