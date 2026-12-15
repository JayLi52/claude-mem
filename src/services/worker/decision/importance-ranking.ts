/**
 * Importance weighting for semantic ranking: unscored rows sit at the neutral
 * middle so scoring never penalizes observations the model has not judged yet.
 */
export function importanceWeight(score: number | null | undefined): number {
  const normalized = typeof score === 'number' && Number.isFinite(score)
    ? (Math.min(Math.max(score, 1), 5) - 1) / 4
    : 0.5;
  return 0.7 + 0.3 * normalized;
}

export function rerankByImportance<T extends { importance_score?: number | null }>(
  rows: T[],
  semanticScoreOf: (row: T, index: number) => number,
): T[] {
  return rows
    .map((row, index) => ({ row, score: semanticScoreOf(row, index) * importanceWeight(row.importance_score) }))
    .sort((a, b) => b.score - a.score)
    .map(entry => entry.row);
}
