export const CONTRIBUTOR_RECOGNITION_TIERS = [
  {
    id: "bronze",
    name: "Bronze",
    minimum: 1,
    maximum: 4,
    range: "1–4 merged PRs",
    color: "#aa6c18",
    softColor: "rgba(170, 108, 24, 0.14)",
    description: "The first steps that help build something bigger.",
  },
  {
    id: "silver",
    name: "Silver",
    minimum: 5,
    maximum: 9,
    range: "5–9 merged PRs",
    color: "#b4b4b4",
    softColor: "rgba(180, 180, 180, 0.14)",
    description: "A steady hand in the work that moves Assembly forward.",
  },
  {
    id: "gold",
    name: "Gold",
    minimum: 10,
    maximum: 19,
    range: "10–19 merged PRs",
    color: "#f4c63f",
    softColor: "rgba(244, 198, 63, 0.14)",
    description: "A sustained contribution to the project and its community.",
  },
  {
    id: "diamond",
    name: "Diamond",
    minimum: 20,
    maximum: null,
    range: "20+ merged PRs",
    color: "#38b6ff",
    softColor: "rgba(56, 182, 255, 0.14)",
    description: "Exceptional commitment, built one contribution at a time.",
  },
] as const;

export type ContributorRecognitionTier =
  (typeof CONTRIBUTOR_RECOGNITION_TIERS)[number];

export function getContributorRecognitionTier(
  mergedPullRequests: number,
): ContributorRecognitionTier | null {
  if (!Number.isInteger(mergedPullRequests) || mergedPullRequests < 1) return null;

  return (
    CONTRIBUTOR_RECOGNITION_TIERS.find(
      (tier) =>
        mergedPullRequests >= tier.minimum &&
        (tier.maximum === null || mergedPullRequests <= tier.maximum),
    ) ?? null
  );
}
