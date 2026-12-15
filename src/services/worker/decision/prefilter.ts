import { createHash } from 'node:crypto';
import { SettingsDefaultsManager } from '../../../shared/SettingsDefaultsManager.js';
import { USER_SETTINGS_PATH } from '../../../shared/paths.js';
import { logger } from '../../../utils/logger.js';
import type { PendingMessageWithId } from '../../worker-types.js';
import { isDecisionConfigured, resolveDecisionConfig, worthRememberProbability } from './DecisionModelClient.js';

// Mutations are the memory system's core signal; never spend a judgment on them.
const ALWAYS_RECORD_TOOLS = new Set(['Edit', 'Write', 'NotebookEdit']);
const CACHE_MAX = 500;
const SUMMARY_CHARS = 2048;

const verdictCache = new Map<string, boolean>();

export function prefilterEnabled(): boolean {
  const settings = SettingsDefaultsManager.loadFromFile(USER_SETTINGS_PATH);
  return settings.CLAUDE_MEM_DECISION_PREFILTER_ENABLED === 'true'
    && isDecisionConfigured(resolveDecisionConfig());
}

function summarize(value: unknown): string {
  if (value === undefined || value === null) return '';
  const text = typeof value === 'string' ? value : JSON.stringify(value);
  return (text ?? '').slice(0, SUMMARY_CHARS);
}

function cacheKey(toolName: string, inputSummary: string): string {
  return `${toolName}:${createHash('sha256').update(inputSummary).digest('hex').slice(0, 16)}`;
}

function rememberVerdict(key: string, worth: boolean): void {
  verdictCache.delete(key);
  verdictCache.set(key, worth);
  if (verdictCache.size > CACHE_MAX) {
    const oldest = verdictCache.keys().next().value;
    if (oldest !== undefined) verdictCache.delete(oldest);
  }
}

/**
 * True only when the decision model confidently says the event carries no
 * long-term value. Every failure path returns false (fail open): the event is
 * recorded exactly as before. Runs at the observer message boundary, never on
 * the hook handoff path.
 */
export async function shouldDropObservation(message: PendingMessageWithId): Promise<boolean> {
  if (message.type !== 'observation') return false;
  const settings = SettingsDefaultsManager.loadFromFile(USER_SETTINGS_PATH);
  if (settings.CLAUDE_MEM_DECISION_PREFILTER_ENABLED !== 'true') return false;
  if (!isDecisionConfigured(resolveDecisionConfig())) return false;

  const toolName = message.tool_name ?? '';
  if (ALWAYS_RECORD_TOOLS.has(toolName)) return false;

  const inputSummary = summarize(message.tool_input);
  const key = cacheKey(toolName, inputSummary);
  const cached = verdictCache.get(key);
  if (cached !== undefined) {
    rememberVerdict(key, cached);
    return !cached;
  }

  const threshold = Number.parseFloat(settings.CLAUDE_MEM_DECISION_PREFILTER_THRESHOLD) || 0.3;
  const timeoutMs = Number.parseInt(settings.CLAUDE_MEM_DECISION_PREFILTER_TIMEOUT_MS, 10) || 800;
  const probability = await worthRememberProbability(
    { toolName, toolInputSummary: inputSummary, toolResponseSummary: summarize(message.tool_response) },
    { timeoutMs, maxRetries: 0 },
  );
  if (probability === null) return false;

  const worth = probability >= threshold;
  rememberVerdict(key, worth);
  if (!worth) {
    logger.info('DECISION', `Prefilter dropped low-value tool event | tool=${toolName} | p=${probability.toFixed(2)}`, {
      toolName,
      probability,
      threshold,
    });
  }
  return !worth;
}
