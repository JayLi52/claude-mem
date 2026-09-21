import { describe, it, expect } from 'bun:test';
import { mkdtempSync, readFileSync, writeFileSync, statSync, existsSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { ChromaMcpManager } from '../../../src/services/sync/ChromaMcpManager.js';

// TS-private static, reachable at runtime — the patch writer is an internal
// detail of the spawn env, tested here directly.
const ensure = (ChromaMcpManager as unknown as {
  ensureDashScopePatchFiles(dir: string): void;
}).ensureDashScopePatchFiles;

function freshDir(): string {
  return mkdtempSync(join(tmpdir(), 'dashscope-patch-'));
}

describe('ChromaMcpManager DashScope patch files', () => {
  it('writes sitecustomize.py and usercustomize.py into a fresh dir', () => {
    const dir = freshDir();
    ensure(dir);

    const site = readFileSync(join(dir, 'sitecustomize.py'), 'utf-8');
    const user = readFileSync(join(dir, 'usercustomize.py'), 'utf-8');

    // Markers the KeyError-'dashscope' fix depends on: the post-import hook,
    // the registry insert, and the meta_path install.
    expect(site).toContain("mcp_known_embedding_functions");
    expect(site).toContain("ef['dashscope'] = DashScopeEmbeddingFunction");
    expect(site).toContain('sys.meta_path.insert(0, _ChromaMcpPatcher())');
    expect(site).toContain('DASHSCOPE_EMBEDDING_API_KEY');
    expect(user).toContain('import sitecustomize');
  });

  it('is idempotent — identical files are not rewritten', () => {
    const dir = freshDir();
    ensure(dir);
    const target = join(dir, 'sitecustomize.py');
    const before = statSync(target).mtimeMs;

    // A rewritten file would advance mtime; wait a tick so a rewrite is
    // observable even on coarse-granularity filesystems.
    const spinUntil = Date.now() + 20;
    while (Date.now() < spinUntil) { /* busy wait */ }
    ensure(dir);

    expect(statSync(target).mtimeMs).toBe(before);
  });

  it('repairs a drifted or truncated patch file', () => {
    const dir = freshDir();
    ensure(dir);
    const target = join(dir, 'sitecustomize.py');
    writeFileSync(target, '# corrupted by an older version\n', 'utf-8');

    ensure(dir);

    const restored = readFileSync(target, 'utf-8');
    expect(restored).toContain("ef['dashscope'] = DashScopeEmbeddingFunction");
    expect(existsSync(`${target}.tmp`)).toBe(false);
  });

  it('creates the patch dir when it does not exist yet', () => {
    const dir = join(freshDir(), 'nested', 'python_patches');
    ensure(dir);
    expect(existsSync(join(dir, 'sitecustomize.py'))).toBe(true);
  });
});
