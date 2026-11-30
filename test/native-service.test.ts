import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { test } from 'node:test';

test('native service installer enables its checkout without replacing existing units', {
  skip: process.platform !== 'linux' || process.getuid?.() === 0,
}, () => {
  const dir = mkdtempSync(join(tmpdir(), 'nookframe-install-'));
  const checkout = join(dir, 'checkout with %i');
  const bin = join(dir, 'bin');
  const config = join(dir, 'config');
  const unit = join(config, 'systemd/user/nookframe.service');
  const helper = join(dirname(unit), 'nookframe-restart.service');
  const log = join(dir, 'calls');
  try {
    for (const path of [bin, join(checkout, 'scripts'), join(checkout, '.local'), join(checkout, 'dist/server')]) {
      mkdirSync(path, { recursive: true });
    }
    cpSync(resolve('Makefile'), join(checkout, 'Makefile'));
    for (const name of ['install-native-service.py', 'install-restart-helper.py', 'nookframe.service', 'nookframe-restart.service']) {
      cpSync(resolve('scripts', name), join(checkout, 'scripts', name));
    }
    writeFileSync(join(checkout, '.local/start'), 'export NOOKFRAME_PI_MODE=existing\n');
    writeFileSync(join(bin, 'systemctl'), `#!/bin/bash
set -eu
[[ $1 == --user ]]
echo "\${*:2}" >> "$CALLS"
case "$2" in
  show)
    if [[ \${OTHER_UNIT:-} || -f "$UNIT" ]]; then
      printf 'LoadState=loaded\\nFragmentPath=%s\\n' "\${OTHER_UNIT:-$UNIT}"
    else
      printf 'LoadState=not-found\\nFragmentPath=\\n'
    fi ;;
  daemon-reload) test -f "$UNIT" ;;
  enable) [[ $3 == --now && $4 == nookframe.service ]] ;;
  *) exit 2 ;;
esac
`, { mode: 0o700 });
    const env = { ...process.env, PATH: `${bin}:${dirname(process.execPath)}:${process.env.PATH}`, XDG_CONFIG_HOME: config, UNIT: unit, CALLS: log };
    const install = (otherUnit = '') => spawnSync('make', ['install-native-service'], {
      cwd: checkout, env: { ...env, OTHER_UNIT: otherUnit }, encoding: 'utf8', timeout: 5000,
    });
    const unbuilt = install();
    assert.notEqual(unbuilt.status, 0);
    assert.match(unbuilt.stderr, /Run make install-native first/);
    assert.equal(existsSync(log), false);
    writeFileSync(join(checkout, 'dist/server/main.js'), '');

    const elsewhere = install(join(dir, 'another', 'nookframe.service'));
    assert.notEqual(elsewhere.status, 0);
    assert.match(elsewhere.stderr, /Existing nookframe.service left unchanged/);
    assert.equal(existsSync(unit), false);
    assert.equal(existsSync(helper), false);

    for (let attempt = 0; attempt < 2; attempt++) {
      const result = install();
      assert.equal(result.status, 0, result.stderr);
    }
    const contents = readFileSync(unit, 'utf8');
    assert.ok(contents.includes(`WorkingDirectory=${checkout.replaceAll('%', '%%')}\n`));
    assert.ok(contents.includes(`Environment="PATH=${dirname(process.execPath)}:/usr/local/bin:/usr/bin:/bin"`));
    assert.match(contents, /ExecStart=\/bin\/bash \.local\/start\nRestart=on-failure/);
    assert.match(contents, /WantedBy=default.target/);
    assert.ok(readFileSync(helper, 'utf8').includes(`WorkingDirectory=${checkout.replaceAll('%', '%%')}\n`));
    assert.equal(readFileSync(log, 'utf8').match(/^enable --now nookframe\.service$/gm)?.length, 2);

    const custom = `${contents}\n# custom unit\n`;
    writeFileSync(unit, custom);
    const result = install();
    assert.notEqual(result.status, 0);
    assert.match(result.stderr, /Existing unit left unchanged/);
    assert.equal(readFileSync(unit, 'utf8'), custom);
    assert.equal(readFileSync(log, 'utf8').match(/^enable --now nookframe\.service$/gm)?.length, 2);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
