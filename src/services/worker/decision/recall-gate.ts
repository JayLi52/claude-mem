import { SettingsDefaultsManager } from '../../../shared/SettingsDefaultsManager.js';
import { USER_SETTINGS_PATH } from '../../../shared/paths.js';
import { logger } from '../../../utils/logger.js';
import { isDecisionConfigured, relevanceProbabilityBatch, resolveDecisionConfig } from './DecisionModelClient.js';

export function recallGateEnabled(): boolean {
  const settings = SettingsDefaultsManager.loadFromFile(USER_SETTINGS_PATH);
  return settings.CLAUDE_MEM_DECISION_RECALL_GATE_ENABLED === 'true'
    && isDecisionConfigured(resolveDecisionConfig());
}

/**
 * Filter semantic-injection candidates by decision-model relevance. Fail-open:
 * on any failure the original candidate list is returned untouched.
 */
export async function gateRecallCandidates<T extends { id: number | string; title?: string | null; narrative?: string | null }>(
  query: string,
  observations: T[],
): Promise<T[]> {
  if (observations.length === 0) return observations;
  const settings = SettingsDefaultsManager.loadFromFile(USER_SETTINGS_PATH);
  const threshold = Number.parseFloat(settings.CLAUDE_MEM_DECISION_RECALL_THRESHOLD) || 0.35;
  const timeoutMs = Number.parseInt(settings.CLAUDE_MEM_DECISION_RECALL_TIMEOUT_MS, 10) || 1200;

  const probs = await relevanceProbabilityBatch(
    query,
    observations.map(obs => ({
      id: String(obs.id),
      title: obs.title ?? '',
      narrative: obs.narrative ?? '',
    })),
    { timeoutMs, maxRetries: 0 },
  );
  if (!probs) {
    logger.warn('DECISION', 'Recall gate failed; injecting unfiltered candidates', {
      candidates: observations.length,
    });
    return observations;
  }
  const kept = observations.filter(obs => (probs.get(String(obs.id)) ?? 1) >= threshold);
  logger.info('DECISION', `Recall gate kept ${kept.length}/${observations.length} candidates`, {
    kept: kept.length,
    candidates: observations.length,
    threshold,
  });
  return kept;
}
