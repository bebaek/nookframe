import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readlinkSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { test } from 'node:test';

test('native service installs separately and migrates without moving legacy data', {
  skip: process.platform !== 'linux' || process.getuid?.() === 0,
}, () => {
  for (const kind of ['fresh', 'wrapper', 'direct']) {
    const migrate = kind !== 'fresh';
    const dir = mkdtempSync(join(tmpdir(), 'native-install-'));
    const checkout = join(dir, 'checkout');
    const scripts = join(checkout, 'scripts');
    const data = join(dir, 'data');
    const state = join(dir, 'state');
    const config = join(dir, 'config');
    const home = join(data, 'nookframe');
    const unit = join(config, 'systemd/user/nookframe.service');
    const legacy = join(checkout, '.local/start');
    try {
      mkdirSync(scripts, { recursive: true });
      mkdirSync(dirname(unit), { recursive: true });
      for (const file of ['nookframe.service', 'install-native-service.py', 'install-native.sh']) {
        cpSync(resolve('scripts', file), join(scripts, file));
      }
      const fake = (file: string, body: string) => writeFileSync(join(dir, file), `#!/bin/bash\nset -eu\n${body}\n`, { mode: 0o700 });
      fake('npm', '[[ $1 == --version ]]; echo 11.0.0');
      writeFileSync(join(scripts, 'stage-native-release.sh'), 'mkdir -p "$2/test"; printf "%s\\n" "$2/test"\n');
      fake('systemctl', `case "$2:\${6:-}" in
        show:--value)
          case "$5" in
            WorkingDirectory) echo "$INSTALL" ;;
            MainPID) echo 0 ;;
            *) echo 'argv[]=/bin/bash ./start ;' ;;
          esac ;;
        show:*) if [[ -f $UNIT ]]; then
            printf 'LoadState=loaded\\nActiveState=inactive\\nFragmentPath=%s\\n' "$UNIT"
            if [[ $KIND == direct ]]; then
              printf 'WorkingDirectory=!/home/test\\nExecStart={ path=%s/.local/start ; argv[]=%s/.local/start ; }\\n' "$PWD" "$PWD"
            else
              printf 'WorkingDirectory=%s\\nExecStart={ path=/bin/bash ; argv[]=/bin/bash .local/start ; }\\n' "$PWD"
            fi
          else echo LoadState=not-found; fi ;;
        daemon-reload:*|enable:*|start:*) ;;
        *) exit 2 ;;
      esac`);
      const env = { ...process.env, PATH: `${dir}:${dirname(process.execPath)}:${process.env.PATH}`, XDG_CONFIG_HOME: config,
        XDG_DATA_HOME: data, XDG_STATE_HOME: state, UNIT: unit, INSTALL: home, KIND: kind, NOOKFRAME_TMUX_SOCKET: '' };
      const run = (...args: string[]) => spawnSync('python3', ['scripts/install-native-service.py', ...args], {
        cwd: checkout, env, encoding: 'utf8', timeout: 10000,
      });
      if (migrate) {
        mkdirSync(dirname(legacy));
        const cd = kind === 'direct' ? 'cd -- "$(dirname -- "$0")/.."' : `cd -- ${checkout}`;
        writeFileSync(legacy, `#!/bin/bash\n${cd}\nexport STATE_DIR="$PWD/.local/state"\nexec node dist/server/main.js\n`);
        if (kind === 'direct') {
          writeFileSync(join(dir, 'external.service'), '# previous unit\n');
          symlinkSync(join(dir, 'external.service'), unit);
        } else {
          writeFileSync(unit, '# previous unit\n');
        }
        assert.match(run('--isolated').stderr, /Existing unit left unchanged/);
        assert.equal(readFileSync(unit, 'utf8'), '# previous unit\n');
      }
      const result = migrate ? run('--migrate') : run('--isolated');
      assert.equal(result.status, 0, result.stderr);
      assert.equal(readlinkSync(join(home, 'current')), join(home, 'releases/test'));
      assert.ok(readFileSync(unit, 'utf8').includes(`WorkingDirectory=${home}\n`));
      const launcher = readFileSync(join(home, 'start'), 'utf8');
      assert.ok(launcher.includes(`cd -- ${join(home, 'current')}\n`));
      if (migrate) {
        assert.match(launcher, /\$legacy_dir\/\.local\/state/);
        assert.equal(readFileSync(`${unit}.checkout-backup`, 'utf8'), '# previous unit\n');
        assert.equal(existsSync(legacy), true);
        if (kind === 'direct') {
          assert.equal(readlinkSync(`${unit}.checkout-backup`), join(dir, 'external.service'));
          assert.equal(readFileSync(join(dir, 'external.service'), 'utf8'), '# previous unit\n');
        }
      } else {
        assert.ok(launcher.includes(join(state, 'nookframe/state')));
        assert.equal(existsSync(join(state, 'nookframe/access-token')), true);
        assert.equal(existsSync(legacy), false);
      }
    } finally { rmSync(dir, { recursive: true, force: true }); }
  }
});
