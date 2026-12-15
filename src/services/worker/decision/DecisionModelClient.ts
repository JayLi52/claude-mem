import { SettingsDefaultsManager } from '../../../shared/SettingsDefaultsManager.js';
import { USER_SETTINGS_PATH } from '../../../shared/paths.js';
import { fetchWithTimeout } from '../../../shared/worker-utils.js';
import { logger } from '../../../utils/logger.js';
import { ClassifiedProviderError } from '../provider-errors.js';
import { withRetry } from '../retry.js';

export interface DecisionQuestion {
  type: 'choice' | 'noul' | 'score';
  instructions: string;
  criteria?: Record<string, string> | string[];
}

export interface DecisionAnswer {
  type: string;
  choice?: string;
  noul?: number;
  score?: number;
  confidence?: number;
  probabilities?: Record<string, number>;
}

export interface DecisionJudgeOptions {
  timeoutMs: number;
  maxRetries: number;
}

const MAX_QUESTIONS_PER_REQUEST = 16;

export interface DecisionConfig {
  enabled: boolean;
  apiKey: string;
  baseUrl: string;
  model: string;
}

export function resolveDecisionConfig(
  settingsPath: string = USER_SETTINGS_PATH,
): DecisionConfig {
  const settings = SettingsDefaultsManager.loadFromFile(settingsPath);
  return {
    enabled: settings.CLAUDE_MEM_DECISION_MODEL_ENABLED === 'true',
    apiKey: (settings.CLAUDE_MEM_DECISION_MODEL_API_KEY ?? '').trim(),
    baseUrl: (settings.CLAUDE_MEM_DECISION_MODEL_BASE_URL ?? '').trim().replace(/\/+$/, ''),
    model: settings.CLAUDE_MEM_DECISION_MODEL_MODEL || 'decision-model',
  };
}

export function isDecisionConfigured(config: DecisionConfig): boolean {
  return config.enabled && config.apiKey.length > 0 && config.baseUrl.length > 0;
}

function classifyHttpError(status: number, body: string, retryAfterMs?: number): ClassifiedProviderError {
  if (status === 429 || status === 529) {
    return new ClassifiedProviderError(`decision-model rate limited (${status})`, {
      kind: 'rate_limit', retryAfterMs, cause: null,
    });
  }
  if (status === 401 || status === 403) {
    return new ClassifiedProviderError(`decision-model auth rejected (${status})`, {
      kind: 'auth_invalid', cause: null,
    });
  }
  if (status === 400 || status === 422) {
    return new ClassifiedProviderError(`decision-model request rejected (${status}): ${body.slice(0, 300)}`, {
      kind: 'unrecoverable', cause: null,
    });
  }
  return new ClassifiedProviderError(`decision-model HTTP ${status}: ${body.slice(0, 300)}`, {
    kind: 'transient', cause: null,
  });
}

/**
 * One System One forward pass per chunk of <=16 questions. Returns null on any
 * failure so callers fail open; a partial chunk failure discards the whole
 * batch rather than mixing judged and unjudged items.
 */
export async function judgeBatch(
  state: string | object,
  questions: Record<string, DecisionQuestion>,
  opts: DecisionJudgeOptions,
  settingsPath: string = USER_SETTINGS_PATH,
): Promise<Map<string, DecisionAnswer> | null> {
  const config = resolveDecisionConfig(settingsPath);
  if (!isDecisionConfigured(config)) return null;
  const ids = Object.keys(questions);
  if (ids.length === 0) return new Map();

  const answers = new Map<string, DecisionAnswer>();
  for (let start = 0; start < ids.length; start += MAX_QUESTIONS_PER_REQUEST) {
    const chunk: Record<string, DecisionQuestion> = {};
    for (const id of ids.slice(start, start + MAX_QUESTIONS_PER_REQUEST)) chunk[id] = questions[id];
    try {
      const result = await withRetry(async (signal) => {
        const response = await fetchWithTimeout(`${config.baseUrl}/systemone`, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Authorization: `Bearer ${config.apiKey}`,
          },
          body: JSON.stringify({ model: config.model, state, questions: chunk }),
          signal,
        }, opts.timeoutMs);
        if (!response.ok) {
          const body = await response.text().catch(() => '');
          const retryAfter = response.headers.get('retry-after');
          throw classifyHttpError(
            response.status,
            body,
            retryAfter ? Number(retryAfter) * 1000 : undefined,
          );
        }
        return await response.json() as { answers?: Record<string, DecisionAnswer> };
      }, {
        maxRetries: opts.maxRetries,
        perAttemptTimeoutMs: opts.timeoutMs,
        baseDelayMs: 500,
        maxDelayMs: 4000,
        label: 'decision-model',
      });
      for (const [id, answer] of Object.entries(result.answers ?? {})) answers.set(id, answer);
    } catch (err) {
      logger.warn('DECISION', 'judgeBatch failed; caller fails open', {
        questions: ids.length,
        error: err instanceof Error ? err.message : String(err),
      });
      return null;
    }
  }
  return answers;
}

export function worthRememberProbability(
  payload: { toolName: string; toolInputSummary: string; toolResponseSummary: string },
  opts: DecisionJudgeOptions,
  settingsPath?: string,
): Promise<number | null> {
  return judgeBatch(
    {
      tool_name: payload.toolName,
      tool_input: payload.toolInputSummary,
      tool_response: payload.toolResponseSummary,
    },
    {
      worth: {
        type: 'noul',
        instructions: '判断该工具调用是否包含值得长期记忆的信息：代码修改、错误修复、架构决策、配置变更、新发现值得记录；纯浏览性读取、目录列举、重复查询不值得。',
      },
    },
    opts,
    settingsPath,
  ).then(answers => answers?.get('worth')?.noul ?? null);
}

export const IMPORTANCE_LEGEND = [
  '琐碎操作，无长期价值',
  '常规读取或例行操作',
  '普通发现或一般性改动',
  '关键修复、重要决策或配置变更',
  '影响架构、长期约束或跨会话复用价值',
];

/** Returns raw 0-based weighted level index per observation id; null on failure. */
export function scoreImportanceBatch(
  observations: { id: string; text: string }[],
  opts: DecisionJudgeOptions,
  settingsPath?: string,
): Promise<Map<string, number> | null> {
  if (observations.length === 0) return Promise.resolve(new Map());
  const questions: Record<string, DecisionQuestion> = {};
  for (const obs of observations) {
    questions[obs.id] = {
      type: 'score',
      instructions: `观察记录「${obs.text.slice(0, 1500)}」的长期记忆重要性等级？`,
      criteria: IMPORTANCE_LEGEND,
    };
  }
  return judgeBatch({ task: '评估记忆观察记录的长期重要性' }, questions, opts, settingsPath)
    .then(answers => {
      if (!answers) return null;
      const scores = new Map<string, number>();
      for (const obs of observations) {
        const score = answers.get(obs.id)?.score;
        if (typeof score === 'number') scores.set(obs.id, score);
      }
      return scores;
    });
}

/** Returns P(relevant) per observation id; null on failure. */
export function relevanceProbabilityBatch(
  query: string,
  observations: { id: string; title: string; narrative: string }[],
  opts: DecisionJudgeOptions,
  settingsPath?: string,
): Promise<Map<string, number> | null> {
  if (observations.length === 0) return Promise.resolve(new Map());
  const questions: Record<string, DecisionQuestion> = {};
  for (const obs of observations) {
    questions[obs.id] = {
      type: 'noul',
      instructions: `历史观察记录「${obs.title}: ${obs.narrative}`.slice(0, 1200) + '」与用户当前任务提示是否相关？仅主题、文件、问题域实质相关才算，泛泛相似不算。',
    };
  }
  return judgeBatch({ current_task: query.slice(0, 4000) }, questions, opts, settingsPath)
    .then(answers => {
      if (!answers) return null;
      const probs = new Map<string, number>();
      for (const obs of observations) {
        const p = answers.get(obs.id)?.noul;
        if (typeof p === 'number') probs.set(obs.id, p);
      }
      return probs;
    });
}
