import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync, unlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { test } from 'node:test';

test('native tools preview and install use the detected package manager', { skip: process.platform !== 'linux' }, () => {
  const bin = mkdtempSync(join(tmpdir(), 'nookframe-tools-'));
  const log = join(bin, 'calls');
  const script = resolve('scripts/install-native-tools.sh');
  const stub = (name: string, body: string) => writeFileSync(join(bin, name), `#!/bin/bash\n${body}\n`, { mode: 0o700 });
  const run = (...args: string[]) => spawnSync('/bin/bash', [script, ...args], {
    env: { PATH: bin, CALLS: log }, encoding: 'utf8', timeout: 5000,
  });
  try {
    const apt = 'apt-get install tmux jq ripgrep curl util-linux python-is-python3 python3-bs4';
    const dnf = 'dnf install tmux jq ripgrep /usr/bin/curl /usr/bin/flock python3-beautifulsoup4';
    const prefix = process.getuid?.() === 0 ? '' : 'sudo ';
    stub('sudo', 'echo "sudo $*" >> "$CALLS"; exec "$@"');
    stub('apt-get', 'echo "apt-get $*" >> "$CALLS"');
    stub('dnf', 'echo "dnf $*" >> "$CALLS"');
    const plan = run('--dry-run');
    assert.equal(plan.status, 0, plan.stderr);
    assert.equal(plan.stdout.trim(), `${prefix}${apt}`);
    assert.equal(existsSync(log), false);
    const install = run();
    assert.equal(install.status, 0, install.stderr);
    assert.equal(readFileSync(log, 'utf8').trim(), prefix ? `${prefix}${apt}\n${apt}` : apt);

    unlinkSync(join(bin, 'apt-get'));
    const fedora = run('--dry-run');
    assert.equal(fedora.status, 0, fedora.stderr);
    assert.equal(fedora.stdout.trim(), `${prefix}${dnf}`);
    unlinkSync(join(bin, 'dnf'));
    const unsupported = run();
    assert.equal(unsupported.status, 1);
    assert.match(unsupported.stderr, /Install tmux, jq, ripgrep, curl, flock, and Beautiful Soup 4 for Python 3 manually/);
  } finally {
    rmSync(bin, { recursive: true, force: true });
  }
});
