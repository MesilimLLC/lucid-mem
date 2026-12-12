import { test } from 'node:test';
import assert from 'node:assert/strict';
import cp from 'node:child_process';
import { syncBuiltinESMExports } from 'node:module';

async function withMockedSpawn(t) {
  const original = cp.spawnSync;
  const calls = [];
  cp.spawnSync = (...args) => {
    calls.push(args);
    return { status: 0, stdout: '', stderr: '' };
  };
  syncBuiltinESMExports();
  t.after(() => {
    cp.spawnSync = original;
    syncBuiltinESMExports();
  });
  const judge = await import('../lib/judge.mjs?windows-hide-test');
  return { judge, calls };
}

test('judge CLIs spawn without a visible Windows console', async (t) => {
  const { judge, calls } = await withMockedSpawn(t);
  assert.equal(typeof judge.spawnJudge, 'function');

  judge.spawnJudge('C:\\tools\\codex.exe', ['exec'], { encoding: 'utf8' });
  judge.spawnJudge('C:\\tools\\codex.cmd', ['exec'], { encoding: 'utf8' });

  assert.equal(calls.length, 2);
  assert.equal(calls[0][0], 'C:\\tools\\codex.exe');
  assert.equal(calls[0][2].windowsHide, true);
  assert.equal(calls[1][0], 'cmd.exe');
  assert.equal(calls[1][2].windowsHide, true);
});
