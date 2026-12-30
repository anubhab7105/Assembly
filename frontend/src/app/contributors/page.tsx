import Image from "next/image";
import Link from "next/link";
import { ArrowUpRight, Award, GitPullRequest, Users } from "lucide-react";
import { LandingHeader } from "@/components/landing-header";
import { LandingFooter } from "@/components/landing-footer";
import { getAssemblyContributors } from "@/lib/github-contributors";
import { ASSEMBLY_REPOSITORY, publicPageMetadata } from "@/lib/public-site";
import "./contributors.css";

export const metadata = publicPageMetadata(
  "/contributors",
  "Contributors",
  "Meet the developers and open-source contributors building Assembly together.",
);

const CONTRIBUTING_URL = ASSEMBLY_REPOSITORY + "/blob/main/CONTRIBUTING.md";

export default async function ContributorsPage() {
  const { contributors, unavailable } = await getAssemblyContributors();
  const mergedPullRequests = contributors.reduce(
    (total, contributor) => total + contributor.mergedPullRequests,
    0,
  );

  return (
    <main className="assembly-contributors-page">
      <LandingHeader />

      <section className="assembly-contributors-hero">
        <div className="assembly-contributors-container">
          <span className="assembly-contributors-eyebrow">
            The people behind the project
          </span>
          <h1>
            Built by many.
            <br />
            <em>Moving as one.</em>
          </h1>
          <p className="assembly-contributors-lead">
            Assembly is shaped by developers who share ideas, solve problems, and
            make the project better with every contribution. This page recognizes
            the people whose pull requests have made it into the project.
          </p>

          <div className="assembly-contributors-stats" aria-label="Contribution statistics">
            <div>
              <Users aria-hidden="true" />
              <strong>{contributors.length}</strong>
              <span>contributors</span>
            </div>
            <div>
              <GitPullRequest aria-hidden="true" />
              <strong>{mergedPullRequests}</strong>
              <span>merged pull requests</span>
            </div>
          </div>

          <Link className="assembly-contributors-recognition-link" href="/recognition">
            <span className="assembly-contributors-recognition-icon"><Award aria-hidden="true" /></span>
            <span>
              <strong>Get your recognition badge</strong>
              <small>Celebrate the work you&apos;ve merged into Assembly.</small>
            </span>
            <ArrowUpRight aria-hidden="true" />
          </Link>
        </div>
      </section>

      <section className="assembly-contributors-directory">
        <div className="assembly-contributors-container">
          <div className="assembly-contributors-section-heading">
            <div>
              <span className="assembly-contributors-eyebrow">Community directory</span>
              <h2>Meet the contributors<span>.</span></h2>
            </div>
            <a
              className="assembly-contributors-repo-link"
              href={ASSEMBLY_REPOSITORY + "/pulls?q=is%3Apr+is%3Amerged+base%3Amain"}
              target="_blank"
              rel="noopener noreferrer"
            >
              View merged pull requests <ArrowUpRight aria-hidden="true" />
            </a>
          </div>

          {unavailable ? (
            <div className="assembly-contributors-empty" role="status">
              <Users aria-hidden="true" />
              <h3>Contributor data is temporarily unavailable.</h3>
              <p>
                The contributor directory is generated during deployment. Please
                check the repository for the latest contribution activity.
              </p>
              <a href={ASSEMBLY_REPOSITORY} target="_blank" rel="noopener noreferrer">
                Visit Assembly on GitHub <ArrowUpRight aria-hidden="true" />
              </a>
            </div>
          ) : contributors.length > 0 ? (
            <div className="assembly-contributors-grid">
              {contributors.map((contributor) => (
                <a
                  key={contributor.login.toLowerCase()}
                  className="assembly-contributor-card"
                  href={contributor.profileUrl}
                  target="_blank"
                  rel="noopener noreferrer"
                  aria-label={"Visit " + contributor.name + " (@" + contributor.login + ") on GitHub"}
                >
                  <div className="assembly-contributor-avatar-wrap">
                    <Image
                      src={contributor.avatarUrl}
                      alt={contributor.name + "'s GitHub avatar"}
                      width={88}
                      height={88}
                      unoptimized
                      className="assembly-contributor-avatar"
                    />
                  </div>
                  <div className="assembly-contributor-details">
                    <h3>{contributor.name}</h3>
                    <span>@{contributor.login}</span>
                  </div>
                  <ArrowUpRight
                    className="assembly-contributor-arrow"
                    aria-hidden="true"
                  />
                </a>
              ))}
            </div>
          ) : (
            <div className="assembly-contributors-empty">
              <Users aria-hidden="true" />
              <h3>The first contribution is waiting to happen.</h3>
              <p>
                Help shape Assembly by fixing a bug, improving the experience, or
                making the documentation clearer.
              </p>
            </div>
          )}
        </div>
      </section>

      <section className="assembly-contributors-join">
        <div className="assembly-contributors-container">
          <span className="assembly-contributors-eyebrow">Your work belongs here</span>
          <h2>There&apos;s room for one more.</h2>
          <p>
            You don&apos;t need to build an agent from scratch. Better tests,
            documentation, accessibility, security, and thoughtful fixes all
            help move Assembly forward.
          </p>
          <div className="assembly-contributors-actions">
            <a href={CONTRIBUTING_URL} target="_blank" rel="noopener noreferrer">
              Read the contribution guide <ArrowUpRight aria-hidden="true" />
            </a>
            <a
              className="assembly-contributors-secondary-action"
              href={ASSEMBLY_REPOSITORY}
              target="_blank"
              rel="noopener noreferrer"
            >
              <Users aria-hidden="true" /> Explore the repository
            </a>
          </div>
        </div>
      </section>

      <LandingFooter />
    </main>
  );
}
