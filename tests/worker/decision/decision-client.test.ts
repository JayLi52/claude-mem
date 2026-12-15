import { describe, it, expect, beforeEach, afterEach, spyOn, mock } from 'bun:test';
import { SettingsDefaultsManager } from '../../../src/shared/SettingsDefaultsManager.js';
import {
  judgeBatch,
  worthRememberProbability,
  scoreImportanceBatch,
  relevanceProbabilityBatch,
  IMPORTANCE_LEGEND,
} from '../../../src/services/worker/decision/DecisionModelClient.js';

const CONFIGURED = {
  CLAUDE_MEM_DECISION_MODEL_ENABLED: 'true',
  CLAUDE_MEM_DECISION_MODEL_API_KEY: 'sk-sp-test',
  CLAUDE_MEM_DECISION_MODEL_BASE_URL: 'https://token-plan.example/compatible-mode/v1',
  CLAUDE_MEM_DECISION_MODEL_MODEL: 'decision-model',
};

const OPTS = { timeoutMs: 500, maxRetries: 0 };

function answersResponse(answers: Record<string, unknown>) {
  return new Response(JSON.stringify({ model: 'decision-model', answers }), { status: 200 });
}

describe('DecisionModelClient', () => {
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

  it('returns null without fetching when disabled or key missing', async () => {
    loadSpy.mockImplementation(() => ({ ...CONFIGURED, CLAUDE_MEM_DECISION_MODEL_ENABLED: 'false' }) as never);
    const fetchMock = mock(() => Promise.resolve(answersResponse({})));
    global.fetch = fetchMock as never;
    expect(await judgeBatch('s', { a: { type: 'noul', instructions: 'x' } }, OPTS)).toBeNull();
    expect(fetchMock).not.toHaveBeenCalled();

    loadSpy.mockImplementation(() => ({ ...CONFIGURED, CLAUDE_MEM_DECISION_MODEL_API_KEY: '' }) as never);
    expect(await judgeBatch('s', { a: { type: 'noul', instructions: 'x' } }, OPTS)).toBeNull();
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('posts System One body and maps answers', async () => {
    const fetchMock = mock(() => Promise.resolve(answersResponse({
      worth: { type: 'noul', noul: 0.8 },
    })));
    global.fetch = fetchMock as never;
    const answers = await judgeBatch({ tool: 'Bash' }, { worth: { type: 'noul', instructions: 'x' } }, OPTS);
    expect(answers?.get('worth')?.noul).toBe(0.8);
    const [url, init] = fetchMock.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe('https://token-plan.example/compatible-mode/v1/systemone');
    expect((init.headers as Record<string, string>).Authorization).toBe('Bearer sk-sp-test');
    const body = JSON.parse(init.body as string);
    expect(body.model).toBe('decision-model');
    expect(body.questions.worth.type).toBe('noul');
  });

  it('splits more than 16 questions into chunks', async () => {
    const fetchMock = mock(() => Promise.resolve(answersResponse({})));
    global.fetch = fetchMock as never;
    const questions: Record<string, { type: 'noul'; instructions: string }> = {};
    for (let i = 0; i < 20; i++) questions[`q${i}`] = { type: 'noul', instructions: 'x' };
    const answers = await judgeBatch('s', questions, OPTS);
    expect(answers).not.toBeNull();
    expect(fetchMock.mock.calls.length).toBe(2);
    const first = JSON.parse((fetchMock.mock.calls[0] as unknown as [string, RequestInit])[1].body as string);
    const second = JSON.parse((fetchMock.mock.calls[1] as unknown as [string, RequestInit])[1].body as string);
    expect(Object.keys(first.questions).length).toBe(16);
    expect(Object.keys(second.questions).length).toBe(4);
  });

  it('fails open on 401 and 422 without retrying', async () => {
    for (const status of [401, 422]) {
      const fetchMock = mock(() => Promise.resolve(new Response('nope', { status })));
      global.fetch = fetchMock as never;
      expect(await judgeBatch('s', { a: { type: 'noul', instructions: 'x' } }, { timeoutMs: 500, maxRetries: 2 })).toBeNull();
      expect(fetchMock.mock.calls.length).toBe(1);
    }
  });

  it('retries 429 with backoff then succeeds', async () => {
    let calls = 0;
    const fetchMock = mock(() => {
      calls += 1;
      if (calls === 1) return Promise.resolve(new Response('slow down', { status: 429 }));
      return Promise.resolve(answersResponse({ a: { type: 'noul', noul: 0.9 } }));
    });
    global.fetch = fetchMock as never;
    const answers = await judgeBatch('s', { a: { type: 'noul', instructions: 'x' } }, { timeoutMs: 500, maxRetries: 2 });
    expect(answers?.get('a')?.noul).toBe(0.9);
    expect(calls).toBe(2);
  }, 10000);

  it('fails open on network error and timeout', async () => {
    global.fetch = mock(() => Promise.reject(new Error('ECONNREFUSED'))) as never;
    expect(await judgeBatch('s', { a: { type: 'noul', instructions: 'x' } }, OPTS)).toBeNull();

    global.fetch = mock((_url: string, init: RequestInit) => new Promise<Response>((_resolve, reject) => {
      init.signal?.addEventListener('abort', () => reject(new DOMException('timed out', 'TimeoutError')));
    })) as never;
    expect(await judgeBatch('s', { a: { type: 'noul', instructions: 'x' } }, { timeoutMs: 100, maxRetries: 0 })).toBeNull();
  }, 10000);

  it('worthRememberProbability extracts P(yes)', async () => {
    global.fetch = mock(() => Promise.resolve(answersResponse({ worth: { type: 'noul', noul: 0.2 } }))) as never;
    const p = await worthRememberProbability({ toolName: 'Read', toolInputSummary: '{}', toolResponseSummary: '' }, OPTS);
    expect(p).toBe(0.2);
  });

  it('scoreImportanceBatch maps weighted scores and drops missing answers', async () => {
    global.fetch = mock(() => Promise.resolve(answersResponse({
      o1: { type: 'score', score: 3.4, confidence: 0.9 },
    }))) as never;
    const scores = await scoreImportanceBatch([
      { id: 'o1', text: 'fixed auth bug' },
      { id: 'o2', text: 'listed dir' },
    ], OPTS);
    expect(scores?.get('o1')).toBe(3.4);
    expect(scores?.has('o2')).toBe(false);
    const body = JSON.parse((global.fetch as unknown as { mock: { calls: [string, RequestInit][] } }).mock.calls[0][1].body as string);
    expect(body.questions.o1.criteria).toEqual(IMPORTANCE_LEGEND);
  });

  it('relevanceProbabilityBatch maps P(relevant)', async () => {
    global.fetch = mock(() => Promise.resolve(answersResponse({
      o1: { type: 'noul', noul: 0.7 },
      o2: { type: 'noul', noul: 0.1 },
    }))) as never;
    const probs = await relevanceProbabilityBatch('fix login bug', [
      { id: 'o1', title: 'auth fix', narrative: 'token refresh' },
      { id: 'o2', title: 'css tweak', narrative: 'button color' },
    ], OPTS);
    expect(probs?.get('o1')).toBe(0.7);
    expect(probs?.get('o2')).toBe(0.1);
  });
});
