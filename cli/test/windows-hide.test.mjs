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
  const core = await import('../lib/core.mjs?windows-hide-test');
  const judge = await import('../lib/judge.mjs?windows-hide-test');
  return { core, judge, calls };
}

test('background git and binary-lookup children hide Windows consoles', async (t) => {
  const { core, judge, calls } = await withMockedSpawn(t);

  core.sh('git', ['status']);
  judge.findBin('windows-hide-probe');

  assert.equal(calls.length, 2);
  assert.equal(calls[0][0], 'git');
  assert.equal(calls[0][2].windowsHide, true);
  assert.equal(calls[1][0], process.platform === 'win32' ? 'where' : 'which');
  assert.equal(calls[1][2].windowsHide, true);
});