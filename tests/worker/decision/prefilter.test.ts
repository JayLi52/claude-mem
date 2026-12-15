import { describe, it, expect, beforeEach, afterEach, spyOn, mock } from 'bun:test';
import { SettingsDefaultsManager } from '../../../src/shared/SettingsDefaultsManager.js';
import { shouldDropObservation } from '../../../src/services/worker/decision/prefilter.js';
import type { PendingMessageWithId } from '../../../src/services/worker-types.js';

const CONFIGURED = {
  CLAUDE_MEM_DECISION_MODEL_ENABLED: 'true',
  CLAUDE_MEM_DECISION_MODEL_API_KEY: 'sk-sp-test',
  CLAUDE_MEM_DECISION_MODEL_BASE_URL: 'https://token-plan.example/compatible-mode/v1',
  CLAUDE_MEM_DECISION_MODEL_MODEL: 'decision-model',
  CLAUDE_MEM_DECISION_PREFILTER_ENABLED: 'true',
  CLAUDE_MEM_DECISION_PREFILTER_THRESHOLD: '0.3',
  CLAUDE_MEM_DECISION_PREFILTER_TIMEOUT_MS: '500',
};

function message(overrides: Partial<PendingMessageWithId> = {}): PendingMessageWithId {
  return {
    type: 'observation',
    tool_name: 'Bash',
    tool_input: { command: 'ls -la' },
    tool_response: 'file list',
    _persistentId: 1,
    _originalTimestamp: Date.now(),
    ...overrides,
  };
}

function noulResponse(p: number) {
  return new Response(JSON.stringify({ answers: { worth: { type: 'noul', noul: p } } }), { status: 200 });
}

describe('decision prefilter', () => {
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

  it('keeps events when the feature is off', async () => {
    loadSpy.mockImplementation(() => ({ ...CONFIGURED, CLAUDE_MEM_DECISION_PREFILTER_ENABLED: 'false' }) as never);
    const fetchMock = mock(() => Promise.resolve(noulResponse(0)));
    global.fetch = fetchMock as never;
    expect(await shouldDropObservation(message())).toBe(false);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('drops low-value events and keeps high-value ones', async () => {
    global.fetch = mock(() => Promise.resolve(noulResponse(0.1))) as never;
    expect(await shouldDropObservation(message({ tool_input: { command: 'ls' } }))).toBe(true);

    global.fetch = mock(() => Promise.resolve(noulResponse(0.9))) as never;
    expect(await shouldDropObservation(message({ tool_input: { command: 'grep error src/' } }))).toBe(false);
  });

  it('never judges Edit/Write/NotebookEdit', async () => {
    const fetchMock = mock(() => Promise.resolve(noulResponse(0)));
    global.fetch = fetchMock as never;
    for (const tool of ['Edit', 'Write', 'NotebookEdit']) {
      expect(await shouldDropObservation(message({ tool_name: tool }))).toBe(false);
    }
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('fails open on API failure', async () => {
    global.fetch = mock(() => Promise.resolve(new Response('boom', { status: 500 }))) as never;
    expect(await shouldDropObservation(message({ tool_input: { command: 'unique-failure-case' } }))).toBe(false);
  });

  it('caches verdicts per tool+input', async () => {
    const fetchMock = mock(() => Promise.resolve(noulResponse(0.1)));
    global.fetch = fetchMock as never;
    const msg = message({ tool_input: { command: 'cached-command' } });
    expect(await shouldDropObservation(msg)).toBe(true);
    expect(await shouldDropObservation(msg)).toBe(true);
    expect(fetchMock.mock.calls.length).toBe(1);
  });

  it('ignores non-observation messages', async () => {
    const fetchMock = mock(() => Promise.resolve(noulResponse(0)));
    global.fetch = fetchMock as never;
    expect(await shouldDropObservation(message({ type: 'summarize' }))).toBe(false);
    expect(fetchMock).not.toHaveBeenCalled();
  });
});
