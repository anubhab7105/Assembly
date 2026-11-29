export function requiresCapacityConfirmation(
  requestedTier: number,
  feasibleTier: number,
  confirmedTier?: number,
): boolean {
  if (confirmedTier !== undefined) return confirmedTier !== feasibleTier
  return feasibleTier !== requestedTier
}
