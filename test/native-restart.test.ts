import assert from 'node:assert/strict';
import { test } from 'node:test';
import { spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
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

test('native restart waits only from a host terminal and queues on request', { skip: process.platform !== 'linux' }, () => {
  const bin = mkdtempSync(join(tmpdir(), 'native-restart-queue-'));
  const calls = join(bin, 'calls');
  try {
    writeFileSync(join(bin, 'systemctl'), `#!/bin/bash
case "$2:$4" in
  show:-p) if [[ $5 == LoadState ]]; then echo loaded; else pwd -P; fi ;;
  start:*) printf '%s\\n' "$@" > "$CALLS" ;;
  *) exit 2 ;;
esac
`, { mode: 0o700 });
    const run = (target: string, socket = '') => spawnSync('make', [target], {
      env: { ...process.env, PATH: `${bin}:${process.env.PATH}`, CALLS: calls, NOOKFRAME_TMUX_SOCKET: socket },
      encoding: 'utf8', timeout: 5000,
    });
    const refused = run('restart', '/test/socket');
    assert.notEqual(refused.status, 0);
    assert.match(refused.stderr, /make queue-restart/);
    assert.equal(existsSync(calls), false);
    const blocking = run('restart');
    assert.equal(blocking.status, 0, blocking.stderr);
    assert.equal(readFileSync(calls, 'utf8'), '--user\nstart\nnookframe-restart.service\n');
    const queued = run('queue-restart', '/test/socket');
    assert.equal(queued.status, 0, queued.stderr);
    assert.match(queued.stdout, /Restart queued/);
    assert.equal(readFileSync(calls, 'utf8'), '--user\nstart\n--no-block\nnookframe-restart.service\n');
  } finally {
    rmSync(bin, { recursive: true, force: true });
  }
});

test('Nookframe can queue a detached update but cannot wait for one', { skip: process.platform !== 'linux' }, () => {
  const bin = mkdtempSync(join(tmpdir(), 'native-update-queue-'));
  const calls = join(bin, 'calls');
  try {
    writeFileSync(join(bin, 'npm'), '#!/bin/bash\nexit 2\n', { mode: 0o700 });
    writeFileSync(join(bin, 'systemd-run'), '#!/bin/bash\nprintf "%s\\n" "$@" > "$CALLS"\n', { mode: 0o700 });
    const run = (target: string) => spawnSync('make', [target], {
      env: { ...process.env, PATH: `${bin}:${process.env.PATH}`, CALLS: calls, NOOKFRAME_TMUX_SOCKET: '/test/socket' },
      encoding: 'utf8', timeout: 5000,
    });
    assert.notEqual(run('update-native').status, 0);
    assert.equal(existsSync(calls), false);
    const queued = run('queue-update-native');
    assert.equal(queued.status, 0, queued.stderr);
    assert.match(queued.stdout, /Native update queued/);
    const args = readFileSync(calls, 'utf8').trimEnd().split('\n');
    assert.deepEqual(args.slice(0, 3), ['--user', '--no-block', '--unit=nookframe-update.service']);
    assert.deepEqual(args.slice(-3), ['scripts/restart-native.sh', '--update', join(bin, 'npm')]);
  } finally {
    rmSync(bin, { recursive: true, force: true });
  }
});

test('native helper checks dependencies, drains chats and updates only while stopped', { skip: process.platform !== 'linux', timeout: 15000 }, async () => {
  const dir = mkdtempSync(join(tmpdir(), 'restart-helper-'));
  const bin = join(dir, 'bin');
  const runtime = join(dir, 'nookframe-restart');
  mkdirSync(bin); mkdirSync(runtime);
  const restart = resolve('scripts/restart-native.sh');
  const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { cwd: dir, stdio: 'ignore' });
  try {
    await once(child, 'spawn');
    writeFileSync(join(dir, 'package.json'), JSON.stringify({ scripts: { build: 'test -f drained && touch built' } }));
    writeFileSync(join(dir, 'package-lock.json'), '{}');
    mkdirSync(join(dir, 'scripts'));
    mkdirSync(join(dir, 'node_modules'));
    cpSync(resolve('scripts/native-dependencies.mjs'), join(dir, 'scripts/native-dependencies.mjs'));
    const dependency = (mode: string) => spawnSync(process.execPath, ['scripts/native-dependencies.mjs', mode], { cwd: dir }).status;
    const fake = (name: string, script: string) => writeFileSync(join(bin, name), `#!/bin/bash\nset -eu\n${script}\n`, { mode: 0o700 });
    fake('systemctl', `case "$2" in
      show) if [[ -f restarted ]]; then echo "$NEXT_PID"; else echo "$OLD_PID"; fi ;;
      restart) test -f built; touch restarted ;;
      stop) test -f drained; touch stopped ;;
      start) test -f built && test -f rebuilt; touch restarted ;;
      *) exit 2 ;;
    esac`);
    fake('curl', `[[ $7 == "Host: \${NOOKFRAME_RESTART_HOST:-localhost}:3000" && $8 == http://127.0.0.1:3000/healthz/restart ]]
      if [[ -f restarted ]]; then echo "$NEXT_PID:idle";
      elif [[ \${TEST_BUSY:-} && ! -f drained ]]; then touch checked-busy; echo "$OLD_PID:busy";
      elif [[ \${TEST_UPDATE:-} ]]; then echo "$OLD_PID:idle";
      else echo "$OLD_PID:unconfirmed"; fi`);
    fake('npm', `case "$1" in
      --version) exit 0 ;;
      ci) test -f stopped; [[ ! \${TEST_INSTALL_FAIL:-} ]]; touch refreshed ;;
      rebuild) test -f stopped && test -f refreshed; touch rebuilt ;;
      *) exit 2 ;;
    esac`);
    for (const tool of ['python3', 'make', 'c++']) fake(tool, 'exit 0');
    fake('sleep', 'test -f checked-busy; touch drained');
    const env = { ...process.env, PATH: `${bin}:${process.env.PATH}`, XDG_RUNTIME_DIR: dir, RUNTIME_DIRECTORY: runtime, OLD_PID: String(child.pid), NEXT_PID: String(child.pid! + 1) };
    const run = (args: string[] = [], extraEnv = {}) => spawnSync('bash', [restart, ...args], {
      cwd: dir, env: { ...env, ...extraEnv }, encoding: 'utf8', timeout: 5000,
    });
    const missing = run();
    assert.equal(missing.status, 1, missing.stderr);
    assert.match(missing.stderr, /make update-native/);
    assert.equal(existsSync(join(runtime, String(child.pid))), false);
    assert.equal(dependency('record'), 0);
    const normal = run();
    assert.equal(normal.status, 1, normal.stderr);
    assert.match(normal.stderr, /has not confirmed exit/);
    assert.equal(existsSync(join(dir, 'built')), false);
    const override = run(['--allow-unconfirmed'], { TEST_BUSY: '1' });
    assert.equal(override.status, 0, override.stderr);
    assert.match(override.stdout, /Replacement server is listening and ready/);
    for (const file of ['built', 'drained', 'restarted', 'checked-busy']) rmSync(join(dir, file));
    writeFileSync(join(dir, 'package-lock.json'), '{"changed":true}');
    assert.match(run().stderr, /make update-native/);
    const updateArgs = ['--update', join(bin, 'npm')];
    const failedUpdate = run(updateArgs, { TEST_BUSY: '1', TEST_UPDATE: '1', TEST_INSTALL_FAIL: '1' });
    assert.equal(failedUpdate.status, 1, failedUpdate.stderr);
    assert.match(failedUpdate.stderr, /Update did not complete/);
    assert.equal(existsSync(join(dir, 'stopped')), true);
    assert.equal(existsSync(join(dir, 'restarted')), false);
    for (const file of ['stopped', 'drained', 'checked-busy']) rmSync(join(dir, file));
    const update = run(updateArgs, {
      TEST_BUSY: '1', TEST_UPDATE: '1', NOOKFRAME_RESTART_HOST: '127.0.0.1',
    });
    assert.equal(update.status, 0, update.stderr);
    assert.match(update.stdout, /Replacement server is listening and ready/);
    assert.equal(dependency('check'), 0);
  } finally {
    child.kill();
    rmSync(dir, { recursive: true, force: true });
  }
});
