import { LandingHeader } from "@/components/landing-header"
import { LandingFooter } from "@/components/landing-footer"
import { AboutHeroSection } from "@/components/about-hero-section"
import { TextIntroScene } from "@/components/text-intro-scene"
import { AssemblyControlDraggableList } from "@/components/assembly-control-draggable-list"
import { LandingFaqAccordion } from "@/components/landing-faq-accordion"
import { publicSiteUrl } from "@/lib/public-site"

const faqs = [
  {
    question: "Why use more than one model?",
    answer: "Solver agents make an independent first pass before seeing one another's answers. The team then compares responses, challenges disagreements, gathers evidence when research is appropriate, and synthesizes a result with sources and uncertainty where available. Different model families can still share biases.",
  },
  {
    question: "Do I need an account or subscription?",
    answer: "No Assembly account or registration is required. Clone the repository and run the local launcher to start the browser workspace and FastAPI backend together. Assembly itself does not charge; model and search providers control their own pricing, quotas, and billing.",
  },
  {
    question: "Where are my API keys and investigation history stored?",
    answer: "New saved keys are stored locally in the browser profile using IndexedDB with a localStorage fallback. By default, Assembly does not encrypt them or require a passphrase. Anyone with access to the browser profile or same-origin JavaScript may be able to read saved keys. You can add a passphrase in Settings to encrypt them; a script on the page can still read them while they are unlocked. Vaults encrypted by older versions can be migrated once with the previous passphrase, or forgotten and re-added. History and settings are also browser-held and are not encrypted by Assembly. Preflight and run requests send all saved model-provider keys to the configured backend; key tests send only the tested key. A saved Tavily key is sent only when Web Sources is active. Read the Privacy Policy for provider, attachment, and storage details.",
  },
  {
    question: "Does each investigation need all seven model families?",
    answer: "No. Seven families are currently represented in the configured model catalog, but an investigation does not require all of them. The diversity gate requires at least two available model families to start and recommends three. The actual families available to a run depend on the models, keys, and current provider capacity.",
  },
  {
    question: "Does Assembly include dedicated coding, cybersecurity, or data-analysis modes?",
    answer: "No. The implemented team uses general-purpose Solver, Researcher, Critic, and Synthesizer roles. You can ask general investigations about code, cybersecurity, data, business, or academic topics, but dedicated coding workflows, shared code artifacts, and specialized security/performance reviewers are deferred.",
  },
  {
    question: "Can I control how long an investigation runs?",
    answer: "Yes. Choose a 3, 5, 10, or 15 minute time budget before you start. Assembly uses that budget to coordinate the investigation; available providers and quotas can affect what fits.",
  },
]

const schema = {
  "@context": "https://schema.org",
  "@type": "WebSite",
  name: "Assembly",
  url: publicSiteUrl("/"),
  description: "A local-first multi-agent workspace that compares solutions, challenges assumptions, and synthesizes responses with sources and uncertainty where available.",
}

export default function LandingPage() {
  return (
    <div className="assembly-landing-page cin-landing">
      <script
        type="application/ld+json"
        dangerouslySetInnerHTML={{ __html: JSON.stringify(schema) }}
      />

      <div className="assembly-landing-atmosphere" aria-hidden="true">
        <div className="assembly-atmosphere-glow assembly-glow-one" />
        <div className="assembly-atmosphere-glow assembly-glow-two" />
        <div className="assembly-atmosphere-grid" />
      </div>

      <LandingHeader />

      <main id="main-content" tabIndex={-1} className="assembly-landing-curtain">
        <div className="assembly-hero-yellow-stage">
          <AboutHeroSection />
        </div>

        <section id="your-control" className="assembly-control-section">
            <div className="assembly-control-inner">
              <div className="assembly-control-copy">
                <span className="assembly-section-kicker">Built around your control</span>
                <h2>You set the boundaries.<br /><em>Assembly does the <span className="assembly-legwork">legwork.</span></em></h2>
                <p>
                  Choose the time budget, decide which models take part, attach the context that matters, and inspect the answer before you rely on it.
                </p>
              </div>

              <div className="assembly-control-list-wrapper">
                <AssemblyControlDraggableList />
              </div>
            </div>
          </section>

          <section id="faq" className="assembly-faq-section">
            <div className="assembly-faq-inner">
              <div className="assembly-section-heading">
                <div>
                  <span className="assembly-section-kicker">Good to know</span>
                  <h2>Before <em className="assembly-faq-em"><span className="assembly-faq-you">you</span> <span className="assembly-faq-highlight">begin.</span></em></h2>
                </div>
                <p>Clear answers about what Assembly does, what it uses, and what stays in your control.</p>
              </div>
              <LandingFaqAccordion items={faqs} />
            </div>
          </section>

          <section id="get-started" className="assembly-intro-text-section" aria-label="Assembly intro animation">
            <div className="assembly-intro-text-stage">
              <TextIntroScene />
            </div>
          </section>

          <LandingFooter />
        </main>
    </div>
  )
}
