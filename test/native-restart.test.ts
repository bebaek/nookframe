import assert from 'node:assert/strict';
import { test } from 'node:test';
import { spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { Workspace, type Agent } from '../server/workspace.js';

test('drain refuses a new prompt without dispatch and releases after a cancelled restart', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'restart-'));
  let draining = true, sent = false;
  const agent = { onEvent: () => () => {}, prompt: async () => { sent = true; }, stop: async () => {} } as unknown as Agent;
  const ws = new Workspace(agent, dir, undefined, undefined, false, undefined, () => draining);
  try {
    await assert.rejects(ws.prompt('blocked'), /restart queued/);
    assert.equal(sent, false);
    assert.equal(ws.state.busy, false);
    draining = false;
    await ws.prompt('accepted');
    assert.equal(sent, true);
  } finally { await ws.close(); rmSync(dir, { recursive: true, force: true }); }
});

test('native helper refuses uncertainty by default and explicit override still waits for busy work', { skip: process.platform !== 'linux', timeout: 15000 }, async () => {
  const dir = mkdtempSync(join(tmpdir(), 'restart-helper-'));
  const bin = join(dir, 'bin');
  const runtime = join(dir, 'nookframe-restart');
  mkdirSync(bin); mkdirSync(runtime);
  const restart = resolve('scripts/restart-native.sh');
  const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { cwd: dir, stdio: 'ignore' });
  try {
    await once(child, 'spawn');
    writeFileSync(join(dir, 'package.json'), JSON.stringify({ scripts: { build: 'test -f drained && touch built' } }));
    const fake = (name: string, script: string) => writeFileSync(join(bin, name), `#!/bin/bash\nset -eu\n${script}\n`, { mode: 0o700 });
    fake('systemctl', `case "$2" in
      show) if [[ -f restarted ]]; then echo "$NEXT_PID"; else echo "$OLD_PID"; fi ;;
      restart) test -f built; touch restarted ;;
      *) exit 2 ;;
    esac`);
    fake('curl', `if [[ -f restarted ]]; then echo "$NEXT_PID:idle";
      elif [[ \${TEST_BUSY:-} && ! -f drained ]]; then touch checked-busy; echo "$OLD_PID:busy";
      else echo "$OLD_PID:unconfirmed"; fi`);
    fake('sleep', 'test -f checked-busy; touch drained');
    const env = { ...process.env, PATH: `${bin}:${process.env.PATH}`, XDG_RUNTIME_DIR: dir, RUNTIME_DIRECTORY: runtime, OLD_PID: String(child.pid), NEXT_PID: String(child.pid! + 1) };
    const normal = spawnSync('bash', [restart], { cwd: dir, env, encoding: 'utf8', timeout: 5000 });
    assert.equal(normal.status, 1, normal.stderr);
    assert.match(normal.stderr, /has not confirmed exit/);
    assert.equal(existsSync(join(dir, 'built')), false);
    const override = spawnSync('bash', [restart, '--allow-unconfirmed'], { cwd: dir, env: { ...env, TEST_BUSY: '1' }, encoding: 'utf8', timeout: 5000 });
    assert.equal(override.status, 0, override.stderr);
    assert.match(override.stdout, /Replacement server is listening and ready/);
  } finally {
    child.kill();
    rmSync(dir, { recursive: true, force: true });
  }
});
