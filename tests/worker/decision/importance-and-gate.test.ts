import { describe, it, expect, beforeEach, afterEach, spyOn, mock } from 'bun:test';
import { SettingsDefaultsManager } from '../../../src/shared/SettingsDefaultsManager.js';
import { scheduleImportanceScoring } from '../../../src/services/worker/decision/importance-scoring.js';
import { gateRecallCandidates, recallGateEnabled } from '../../../src/services/worker/decision/recall-gate.js';
import { importanceWeight, rerankByImportance } from '../../../src/services/worker/decision/importance-ranking.js';
import type { SessionStore } from '../../../src/services/sqlite/SessionStore.js';

const CONFIGURED = {
  CLAUDE_MEM_DECISION_MODEL_ENABLED: 'true',
  CLAUDE_MEM_DECISION_MODEL_API_KEY: 'sk-sp-test',
  CLAUDE_MEM_DECISION_MODEL_BASE_URL: 'https://token-plan.example/compatible-mode/v1',
  CLAUDE_MEM_DECISION_MODEL_MODEL: 'decision-model',
  CLAUDE_MEM_DECISION_IMPORTANCE_ENABLED: 'true',
  CLAUDE_MEM_DECISION_IMPORTANCE_TIMEOUT_MS: '500',
  CLAUDE_MEM_DECISION_RECALL_GATE_ENABLED: 'true',
  CLAUDE_MEM_DECISION_RECALL_THRESHOLD: '0.35',
  CLAUDE_MEM_DECISION_RECALL_TIMEOUT_MS: '500',
};

const flush = () => new Promise(resolve => setTimeout(resolve, 20));

describe('importance scoring hookup', () => {
  let originalFetch: typeof global.fetch;
  let loadSpy: ReturnType<typeof spyOn>;

  beforeEach(() => {
    originalFetch = global.fetch;
    loadSpy = spyOn(SettingsDefaultsManager, 'loadFromFile').mockImplementation(() => ({ ...CONFIGURED }) as never);
  });

  afterEach(() => {
    global.fetch = originalFetch;
    loadSpy.mockRestore();
  });

  it('stores 1-5 scores fire-and-forget', async () => {
    global.fetch = mock(() => Promise.resolve(new Response(JSON.stringify({
      answers: { '7': { type: 'score', score: 3.4 } },
    }), { status: 200 }))) as never;
    const updateImportanceScores = mock(() => 1);
    const store = { updateImportanceScores } as unknown as SessionStore;

    scheduleImportanceScoring(store, [7], [{ title: 'auth fix', narrative: 'token refresh', facts: [] }]);
    expect(updateImportanceScores).not.toHaveBeenCalled();
    await flush();
    expect(updateImportanceScores.mock.calls[0][0]).toEqual([{ id: 7, score: 4.4 }]);
  });

  it('does nothing when disabled or unconfigured', async () => {
    const fetchMock = mock(() => Promise.resolve(new Response('{}', { status: 200 })));
    global.fetch = fetchMock as never;
    const updateImportanceScores = mock(() => 0);
    const store = { updateImportanceScores } as unknown as SessionStore;

    loadSpy.mockImplementation(() => ({ ...CONFIGURED, CLAUDE_MEM_DECISION_IMPORTANCE_ENABLED: 'false' }) as never);
    scheduleImportanceScoring(store, [1], [{ title: 't', narrative: 'n', facts: [] }]);
    await flush();
    expect(fetchMock).not.toHaveBeenCalled();

    loadSpy.mockImplementation(() => ({ ...CONFIGURED, CLAUDE_MEM_DECISION_MODEL_API_KEY: '' }) as never);
    scheduleImportanceScoring(store, [1], [{ title: 't', narrative: 'n', facts: [] }]);
    await flush();
    expect(fetchMock).not.toHaveBeenCalled();
    expect(updateImportanceScores).not.toHaveBeenCalled();
  });

  it('leaves rows unscored when the API fails', async () => {
    global.fetch = mock(() => Promise.resolve(new Response('boom', { status: 500 }))) as never;
    const updateImportanceScores = mock(() => 0);
    const store = { updateImportanceScores } as unknown as SessionStore;
    scheduleImportanceScoring(store, [1], [{ title: 't', narrative: 'n', facts: [] }]);
    await flush();
    expect(updateImportanceScores).not.toHaveBeenCalled();
  });
});

describe('recall relevance gate', () => {
  let originalFetch: typeof global.fetch;
  let loadSpy: ReturnType<typeof spyOn>;

  beforeEach(() => {
    originalFetch = global.fetch;
    loadSpy = spyOn(SettingsDefaultsManager, 'loadFromFile').mockImplementation(() => ({ ...CONFIGURED }) as never);
  });

  afterEach(() => {
    global.fetch = originalFetch;
    loadSpy.mockRestore();
  });

  const candidates = [
    { id: 1, title: 'auth fix', narrative: 'token refresh' },
    { id: 2, title: 'css tweak', narrative: 'button color' },
  ];

  it('is disabled without the sub-switch or key', () => {
    expect(recallGateEnabled()).toBe(true);
    loadSpy.mockImplementation(() => ({ ...CONFIGURED, CLAUDE_MEM_DECISION_RECALL_GATE_ENABLED: 'false' }) as never);
    expect(recallGateEnabled()).toBe(false);
    loadSpy.mockImplementation(() => ({ ...CONFIGURED, CLAUDE_MEM_DECISION_MODEL_ENABLED: 'false' }) as never);
    expect(recallGateEnabled()).toBe(false);
  });

  it('filters low-relevance candidates', async () => {
    global.fetch = mock(() => Promise.resolve(new Response(JSON.stringify({
      answers: { '1': { type: 'noul', noul: 0.8 }, '2': { type: 'noul', noul: 0.1 } },
    }), { status: 200 }))) as never;
    const kept = await gateRecallCandidates('fix login', candidates);
    expect(kept.map(o => o.id)).toEqual([1]);
  });

  it('fails open on API failure and keeps unjudged candidates', async () => {
    global.fetch = mock(() => Promise.resolve(new Response('boom', { status: 500 }))) as never;
    expect(await gateRecallCandidates('fix login', candidates)).toEqual(candidates);

    global.fetch = mock(() => Promise.resolve(new Response(JSON.stringify({
      answers: { '1': { type: 'noul', noul: 0.05 } },
    }), { status: 200 }))) as never;
    const kept = await gateRecallCandidates('fix login', candidates);
    expect(kept.map(o => o.id)).toEqual([2]);
  });
});

describe('importance ranking', () => {
  it('weights unscored rows neutrally', () => {
    expect(importanceWeight(null)).toBeCloseTo(0.85);
    expect(importanceWeight(undefined)).toBeCloseTo(0.85);
    expect(importanceWeight(1)).toBeCloseTo(0.7);
    expect(importanceWeight(5)).toBeCloseTo(1.0);
    expect(importanceWeight(99)).toBeCloseTo(1.0);
  });

  it('promotes important rows over slightly better semantic matches', () => {
    const rows = [
      { id: 1, importance_score: 1 },
      { id: 2, importance_score: 5 },
    ];
    const ranked = rerankByImportance(rows, (_row, index) => 1 / (1 + index * 0.1));
    expect(ranked.map(r => r.id)).toEqual([2, 1]);
  });

  it('preserves semantic order when scores are equal or absent', () => {
    const rows = [
      { id: 1, importance_score: null },
      { id: 2, importance_score: null },
      { id: 3 },
    ];
    const ranked = rerankByImportance(rows, (_row, index) => 1 / (1 + index));
    expect(ranked.map(r => r.id)).toEqual([1, 2, 3]);
  });
});
