import { SettingsDefaultsManager } from '../../../shared/SettingsDefaultsManager.js';
import { USER_SETTINGS_PATH } from '../../../shared/paths.js';
import { logger } from '../../../utils/logger.js';
import type { SessionStore } from '../../sqlite/SessionStore.js';
import { isDecisionConfigured, resolveDecisionConfig, scoreImportanceBatch } from './DecisionModelClient.js';

/**
 * Fire-and-forget importance scoring after observations are stored. Never
 * blocks or fails the store path; unscored rows keep NULL and rank neutral.
 */
export function scheduleImportanceScoring(
  sessionStore: SessionStore,
  observationIds: number[],
  observations: { title: string | null; narrative: string | null; facts: string[] }[],
): void {
  if (observationIds.length === 0) return;
  const settings = SettingsDefaultsManager.loadFromFile(USER_SETTINGS_PATH);
  if (settings.CLAUDE_MEM_DECISION_IMPORTANCE_ENABLED !== 'true') return;
  if (!isDecisionConfigured(resolveDecisionConfig())) return;

  const items = observationIds.map((id, index) => ({
    id: String(id),
    text: [
      observations[index]?.title,
      observations[index]?.narrative,
      ...(observations[index]?.facts ?? []),
    ].filter(Boolean).join(' '),
  }));
  const timeoutMs = Number.parseInt(settings.CLAUDE_MEM_DECISION_IMPORTANCE_TIMEOUT_MS, 10) || 8000;

  void scoreImportanceBatch(items, { timeoutMs, maxRetries: 2 })
    .then(scores => {
      if (!scores || scores.size === 0) return;
      const rows = [...scores.entries()].map(([id, score]) => ({ id: Number(id), score: score + 1 }));
      const updated = sessionStore.updateImportanceScores(rows);
      logger.info('DECISION', `Importance scores stored | updated=${updated}`, { updated });
    })
    .catch(err => {
      logger.warn('DECISION', 'Importance scoring failed; rows stay unscored', {
        error: err instanceof Error ? err.message : String(err),
      });
    });
}
