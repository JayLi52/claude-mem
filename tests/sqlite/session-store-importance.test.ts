import { describe, it, expect, beforeEach, afterEach } from 'bun:test';
import { SessionStore } from '../../src/services/sqlite/SessionStore.js';

function obs(title: string) {
  return {
    type: 'discovery',
    title,
    subtitle: null,
    facts: ['fact1'],
    narrative: `narrative ${title}`,
    concepts: ['concept1'],
    files_read: [],
    files_modified: [],
  };
}

describe('SessionStore importance scores', () => {
  let store: SessionStore;

  beforeEach(() => {
    store = new SessionStore(':memory:');
  });

  afterEach(() => {
    store.close();
  });

  function insertObservation(title: string): number {
    const id = store.createSDKSession(`content-${title}`, 'project', 'prompt');
    store.updateMemorySessionId(id, `mem-${title}`);
    return store.storeObservation(`mem-${title}`, 'project', obs(title), 1, 0, Date.now()).id;
  }

  it('adds importance_score column and records schema version 77', () => {
    const cols = store.db.query('PRAGMA table_info(observations)').all() as Array<{ name: string }>;
    expect(cols.map(c => c.name)).toContain('importance_score');
    const version = store.db.query('SELECT version FROM schema_versions WHERE version = 77').get();
    expect(version).toBeTruthy();
  });

  it('migration is idempotent across reopen', () => {
    const path = `/tmp/importance-migration-${Date.now()}.db`;
    const first = new SessionStore(path);
    first.close();
    const second = new SessionStore(path);
    const cols = second.db.query('PRAGMA table_info(observations)').all() as Array<{ name: string }>;
    expect(cols.filter(c => c.name === 'importance_score').length).toBe(1);
    second.close();
  });

  it('stores scores without touching sync fields', () => {
    const id = insertObservation('auth fix');
    store.db.prepare('UPDATE observations SET synced_at = ?, sync_rev = ? WHERE id = ?')
      .run(1767225600000, '42', id);

    const updated = store.updateImportanceScores([{ id, score: 4.2 }]);
    expect(updated).toBe(1);

    const row = store.db.query('SELECT importance_score, synced_at, sync_rev FROM observations WHERE id = ?').get(id) as {
      importance_score: number; synced_at: number; sync_rev: string;
    };
    expect(row.importance_score).toBe(4.2);
    expect(row.synced_at).toBe(1767225600000);
    expect(row.sync_rev).toBe('42');
  });

  it('skips unknown ids and non-finite scores', () => {
    const id = insertObservation('real');
    expect(store.updateImportanceScores([{ id: 999999, score: 3 }, { id, score: Number.NaN }])).toBe(0);
    expect(store.updateImportanceScores([])).toBe(0);
  });
});
