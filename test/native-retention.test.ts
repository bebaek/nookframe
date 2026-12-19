import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readlinkSync, rmSync, symlinkSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { test } from 'node:test';

test('native retention keeps healthy rollbacks over newer failed builds and skips unsafe paths', { skip: process.platform !== 'linux' }, () => {
  const home = mkdtempSync(join(tmpdir(), 'retention-'));
  const releases = join(home, 'releases');
  const make = (n: number) => {
    const dir = join(releases, `abcdef123456.0000000${n}`);
    mkdirSync(dir, { mode: 0o700 });
    for (const file of ['bin/nookframe', 'dist/server/main.js', 'dist/web/index.html', 'scripts/stage-native-release.sh']) {
      mkdirSync(join(dir, file, '..'), { recursive: true });
      writeFileSync(join(dir, file), '');
    }
    utimesSync(dir, n, n);
    return dir;
  };
  try {
    mkdirSync(releases);
    const oldest = make(1), rollback = make(2), previous = make(3), failed = make(4), current = make(5);
    const pinned = make(6), incomplete = make(7), busy = make(8), link = join(releases, 'abcdef123456.00000009');
    writeFileSync(join(pinned, '.keep'), '');
    rmSync(join(incomplete, 'bin/nookframe'));
    symlinkSync(oldest, link);
    symlinkSync(current, join(home, 'current'));
    writeFileSync(join(home, 'systemctl'), '#!/bin/bash\necho "$PPID"\n', { mode: 0o700 });
    writeFileSync(join(home, '.maintenance.lock'), '');
    const script = resolve('scripts/retain-native-releases.py');
    const run = (cwd: string, ...args: string[]) => spawnSync('bash', ['-c',
      'exec 9>>"$1/.maintenance.lock"; exec 8<"$2"; shift 2; exec python3 -I "$@"',
      'test', home, join(busy, 'bin/nookframe'), script, home, ...args],
    { cwd, env: { ...process.env, PATH: `${home}:${process.env.PATH}` }, encoding: 'utf8', timeout: 10000 });
    const preview = run(current, '--dry-run');
    assert.equal(preview.status, 0, preview.stderr);
    assert.match(preview.stdout, /Would remove abcdef123456.00000001/);
    assert.ok(existsSync(oldest) && !existsSync(join(home, '.release-history')));
    assert.notEqual(run(previous, '--after-update', previous).status, 0);
    assert.ok(existsSync(oldest));
    const result = run(current, '--after-update', previous);
    assert.equal(result.status, 0, result.stderr);
    assert.ok(!existsSync(oldest) && !existsSync(failed));
    for (const path of [current, previous, rollback, pinned, incomplete, busy]) assert.ok(existsSync(path));
    assert.equal(readlinkSync(link), oldest);
    assert.equal(readFileSync(join(home, '.release-history'), 'utf8').trim().split('\n').length, 2);
    // A failed build with a more recent timestamp cannot replace a confirmed rollback.
    const next = make(1), retry = make(4);
    utimesSync(retry, 10, 10);
    rmSync(join(home, 'current'));
    symlinkSync(next, join(home, 'current'));
    const second = run(next, '--after-update', current);
    assert.equal(second.status, 0, second.stderr);
    assert.ok(existsSync(previous) && existsSync(current) && existsSync(next));
    assert.ok(!existsSync(retry) && !existsSync(rollback));
  } finally { rmSync(home, { recursive: true, force: true }); }
});
