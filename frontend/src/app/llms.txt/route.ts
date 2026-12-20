import { ASSEMBLY_REPOSITORY, publicSiteUrl } from "@/lib/public-site"

export const dynamic = "force-static"

export function GET(): Response {
  const text = `# Assembly

> Assembly is a local-first multi-agent workspace. Agents solve a question independently, compare their answers, and synthesize a result with sources and uncertainty where available.

The public site introduces Assembly. Install the workspace locally to run an investigation with the browser frontend and FastAPI backend. Bring your own model provider keys.

## Public documentation

- [Assembly homepage](${publicSiteUrl("/")}): What Assembly does and how it works.
- [Local setup](${publicSiteUrl("/get-started")}): Install and start the workspace on your machine.
- [Assembly repository](${ASSEMBLY_REPOSITORY}): Source code and documentation.
- [Repository quick start](${ASSEMBLY_REPOSITORY}#quick-start): Prerequisites, launcher commands, and model setup.
- [Privacy policy](${publicSiteUrl("/privacy")}): How the workspace handles browser data and provider requests.
`

  return new Response(text, {
    headers: { "Content-Type": "text/plain; charset=utf-8" },
  })
}
