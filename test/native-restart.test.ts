import assert from 'node:assert/strict';
import { test } from 'node:test';
import { spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readlinkSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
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
    draining = false;
    await ws.prompt('accepted');
    assert.equal(sent, true);
  } finally { await ws.close(); rmSync(dir, { recursive: true, force: true }); }
});

test('maintenance targets select the installed service independently of the checkout', { skip: process.platform !== 'linux' }, () => {
  const dir = mkdtempSync(join(tmpdir(), 'native-maintenance-'));
  const calls = join(dir, 'calls');
  try {
    mkdirSync(join(dir, 'release'));
    symlinkSync(join(dir, 'release'), join(dir, 'current'));
    writeFileSync(join(dir, 'start'), '');
    writeFileSync(join(dir, 'systemctl'), '#!/bin/bash\n[[ $2 == show ]] && echo "$INSTALL"\n', { mode: 0o700 });
    writeFileSync(join(dir, 'systemd-run'), '#!/bin/bash\nprintf "%s\\n" "$@" > "$CALLS"\n', { mode: 0o700 });
    writeFileSync(join(dir, 'npm'), '#!/bin/bash\nexit 1\n', { mode: 0o700 });
    const run = (target: string, socket = '') => spawnSync('make', [target], {
      env: { ...process.env, PATH: `${dir}:${process.env.PATH}`, INSTALL: dir, CALLS: calls, NOOKFRAME_TMUX_SOCKET: socket },
      encoding: 'utf8', timeout: 5000,
    });
    for (const operation of ['restart', 'update-native', 'migrate-native-service']) {
      const denied = run(operation, '/test/socket');
      assert.notEqual(denied.status, 0);
      assert.match(denied.stderr, new RegExp(`queue-${operation}`));
    }
    assert.equal(existsSync(calls), false);
    assert.equal(run('restart').status, 0);
    assert.match(readFileSync(calls, 'utf8'), /^--user\n--wait\n--collect\n--unit=nookframe-release-restart.service\n/);
    assert.ok(readFileSync(calls, 'utf8').includes(join(dir, 'current/scripts/restart-native.sh')));
    assert.equal(run('queue-update-native', '/test/socket').status, 0);
    assert.match(readFileSync(calls, 'utf8'), /^--user\n--no-block\n--collect\n--unit=nookframe-release-update.service\n/);
    assert.match(readFileSync(calls, 'utf8'), /\n--update\n[^\n]+\n[a-f0-9]{40,64}\n$/);
    const migration = run('queue-migrate-native-service', '/test/socket');
    assert.equal(migration.status, 0, migration.stderr);
    assert.match(migration.stdout, /Migration queued/);
    assert.match(readFileSync(calls, 'utf8'), /^--user\n--no-block\n--collect\n--unit=nookframe-release-migrate.service\n/);
    assert.match(readFileSync(calls, 'utf8'), /\n--setenv=NOOKFRAME_BUILD_REVISION=[a-f0-9]{40,64}\n/);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('release update stages before draining and rolls back a bad replacement', { skip: process.platform !== 'linux', timeout: 15000 }, async () => {
  const dir = mkdtempSync(join(tmpdir(), 'release-switch-'));
  const bin = join(dir, 'bin'), scripts = join(dir, 'scripts');
  const previous = join(dir, 'releases/previous'), candidate = join(dir, 'releases/candidate');
  const current = join(dir, 'current');
  mkdirSync(bin); mkdirSync(scripts); mkdirSync(previous, { recursive: true }); mkdirSync(candidate);
  symlinkSync(previous, current);
  const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { cwd: previous, stdio: 'ignore' });
  try {
    await once(child, 'spawn');
    const fake = (name: string, script: string) => writeFileSync(join(bin, name), `#!/bin/bash\nset -eu\n${script}\n`, { mode: 0o700 });
    writeFileSync(join(scripts, 'stage-native-release.sh'), `set -eu
      test ! -e "$XDG_RUNTIME_DIR/nookframe-restart/$OLD_PID"
      test ! -e stopped
      test "$4" = revision
      touch staged
      [[ ! \${FAIL_BUILD:-} ]]
      echo "$CANDIDATE"
    `);
    writeFileSync(join(scripts, 'retain-native-releases.py'), `import os, sys
assert os.path.exists('started') and sys.argv[2:] == ['--after-update', ${JSON.stringify(previous)}]
os.fstat(9)
open('cleanup-called', 'x').close()
sys.exit(1)
`);
    fake('systemctl', `case "$2" in
      show) if [[ -f started ]]; then echo "$NEXT_PID"; else echo "$OLD_PID"; fi ;;
      stop) test -f staged; touch stopped; rm -f started ;;
      start) if [[ $(readlink current) == "$CANDIDATE" && \${FAIL_START:-} ]]; then exit 1; fi; touch started ;;
      restart) touch restarted started ;;
      *) exit 2 ;;
    esac`);
    fake('curl', `[[ $7 == 'Host: localhost:3000' && $8 == http://127.0.0.1:3000/healthz/restart ]]
      if [[ -f started ]]; then echo "$NEXT_PID:idle";
      elif [[ \${UNCERTAIN:-} ]]; then echo "$OLD_PID:unconfirmed";
      else echo "$OLD_PID:idle"; fi`);
    const env = { ...process.env, PATH: `${bin}:${process.env.PATH}`, XDG_RUNTIME_DIR: dir, CANDIDATE: candidate,
      OLD_PID: String(child.pid), NEXT_PID: String(child.pid! + 1), NOOKFRAME_RESTART_HOST: 'localhost', NOOKFRAME_RESTART_PORT: '3000' };
    const restart = resolve('scripts/restart-native.sh');
    const run = (args: string[], extraEnv = {}) => spawnSync('bash', [restart, dir, ...args], {
      cwd: dir, env: { ...env, ...extraEnv }, encoding: 'utf8', timeout: 5000,
    });
    const update = ['--update', '/unused/npm', 'revision'];
    assert.match(run([], { UNCERTAIN: '1' }).stderr, /has not confirmed exit/);
    assert.equal(existsSync(join(dir, 'stopped')), false);
    assert.equal(run(update, { FAIL_BUILD: '1' }).status, 1);
    assert.equal(existsSync(join(dir, 'stopped')), false);
    const failure = run(update, { FAIL_START: '1' });
    assert.equal(failure.status, 1, failure.stderr);
    assert.match(failure.stderr, /restoring previous release/);
    assert.equal(readlinkSync(current), previous);
    assert.equal(existsSync(join(dir, 'started')), true);
    for (const file of ['started', 'stopped']) rmSync(join(dir, file));
    assert.equal(existsSync(join(dir, 'cleanup-called')), false);
    const result = run(update);
    assert.equal(existsSync(join(dir, 'cleanup-called')), true);
    assert.match(result.stderr, /cleanup incomplete/);
    assert.equal(result.status, 0, result.stderr);
    assert.equal(readlinkSync(current), candidate);
    assert.match(result.stdout, /listening and ready/);
    assert.equal(existsSync(join(dir, 'nookframe-restart', String(child.pid))), false);
  } finally { child.kill(); rmSync(dir, { recursive: true, force: true }); }
});
