import { defineConfig } from "vitest/config"
import path from "path"

export default defineConfig({
  test: {
    environment: "node",
    globals: true,
    include: [
      "src/lib/storage.test.ts",
      "src/lib/privacy-notice.test.ts",
      "src/lib/api-client.test.ts",
      "src/lib/api-client-attachments.test.ts",
      "src/lib/history-import.test.ts",
      "src/lib/attachments.test.ts",
      "src/lib/key-vault.test.ts",
      "src/lib/github-contributors.test.ts",
      "src/lib/run-metrics.test.ts",
      "src/lib/run-outcome.test.ts",
      "src/lib/live-run.test.ts",
      "src/lib/desktop-auth.test.ts",
      "src/lib/diversity-gate.test.ts",
      "src/lib/stale-quota.test.ts",
      "src/lib/visible-loop.test.ts",
      "src/components/process-sidebar.test.tsx",
      "src/components/stale-quota-dialog.test.tsx",
      "src/components/assembly-control-draggable-list.test.tsx",
      "src/components/assembly-hero-experience.test.tsx",
      "src/components/brand-orb-mark.test.tsx",
      "src/components/brand-orbs-orbit-engine.test.ts",
      "src/components/text-intro-scene.test.tsx",
      "src/shaders/text-path-studies/TextPathStudies.test.tsx",
      "src/shaders/typography-vortex/typographyVortexRenderer.test.ts",
      "src/app/executions/external-links.test.tsx",
      "src/app/reduced-motion.test.ts",
    ],
  },
  resolve: {
    alias: {
      "@": path.resolve(import.meta.dirname, "./src"),
      "@designcodeio/threeui/style.css": path.resolve(import.meta.dirname, "./src/shaders/threeui.css"),
      "@designcodeio/threeui": path.resolve(import.meta.dirname, "./src/shaders/index.ts"),
    },
  },
})