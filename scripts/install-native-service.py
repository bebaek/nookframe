"""Install a staged native release or migrate a checkout service."""
import fcntl
import os
import shutil
from pathlib import Path
import shlex
import subprocess
from string import Template
import sys
from tempfile import TemporaryDirectory
import time
from contextlib import ExitStack


root = Path(__file__).resolve().parents[1]
unit = 'nookframe.service'


def xdg(name, fallback):
    path = Path(os.environ.get(name) or Path.home() / fallback)
    if not path.is_absolute() or not str(path).isprintable() or str(path).endswith((' ', '\\')):
        raise SystemExit(f'{name} must be a usable absolute path.')
    return path.resolve()


def systemctl(*args):
    return subprocess.check_output(['systemctl', '--user', *args], text=True).rstrip('\n')


def switch(destination, release):
    pending = destination.with_name('.current-install')
    pending.symlink_to(release, target_is_directory=True)
    pending.replace(destination)


def main_pid():
    return int(systemctl('show', unit, '-p', 'MainPID', '--value'))


def wait_ready(pid, release, markers, *, draining=False):
    runtime = Path(os.environ['XDG_RUNTIME_DIR']) / 'nookframe-restart'
    port = os.environ.get('NOOKFRAME_RESTART_PORT', '3000')
    host = os.environ.get('NOOKFRAME_RESTART_HOST', 'localhost')
    if not port.isascii() or not port.isdecimal() or not 0 < int(port) < 65536 or host not in ('localhost', '127.0.0.1'):
        raise RuntimeError('Invalid loopback maintenance host or port.')
    if pid <= 0 or Path(f'/proc/{pid}/cwd').resolve(strict=True) != release:
        raise RuntimeError('Service is not running from the expected directory.')
    runtime.mkdir(mode=0o700, exist_ok=True)
    marker = runtime / str(pid)
    marker.touch(exist_ok=False)
    markers.callback(marker.unlink, missing_ok=True)
    authority = host if int(port) == 80 else f'{host}:{int(port)}'
    deadline = time.monotonic() + (600 if draining else 60)
    while time.monotonic() < deadline and main_pid() == pid:
        try:
            status = subprocess.check_output(['curl', '--noproxy', '*', '-fs', '--max-time', '2',
                                              '-H', f'Host: {authority}', f'http://127.0.0.1:{port}/healthz/restart'], text=True)
        except subprocess.CalledProcessError:
            status = ''
        if status == f'{pid}:idle':
            return
        if status == f'{pid}:unconfirmed':
            raise RuntimeError('Service cannot confirm that an agent exited.')
        time.sleep(1)
    raise RuntimeError('Chat drain failed.' if draining else 'Release readiness check failed.')


def install():
    migrate = sys.argv[1:2] == ['--migrate']
    if sys.platform != 'linux' or os.geteuid() == 0 or os.environ.get('NOOKFRAME_TMUX_SOCKET'):
        raise SystemExit('Run from a Linux host terminal as your regular user (no sudo).')
    if migrate and len(sys.argv) > 3:
        raise SystemExit('Usage: install-native-service.py --migrate [original-checkout]')
    legacy_root = Path(sys.argv[2]).resolve() if migrate and len(sys.argv) == 3 else root
    if not shutil.which('node') or not (npm := shutil.which('npm')):
        raise SystemExit('Install Node.js 24+ with npm and put both on your PATH first.')
    node = Path(subprocess.check_output(['node', '-p',
        'Number(process.versions.node.split(".")[0]) >= 24 ? process.execPath : ""'], text=True).rstrip('\n'))
    if not node.is_absolute() or not node.is_file() or ':' in str(node.parent):
        raise SystemExit('Select a Node.js 24+ installation with npm on your PATH first.')
    npm = Path(npm).absolute()
    env = {**os.environ, 'PATH': f'{node.parent}:{os.environ["PATH"]}'}
    subprocess.run([npm, '--version'], env=env, check=True, stdout=subprocess.DEVNULL)
    home = xdg('XDG_DATA_HOME', '.local/share') / 'nookframe'
    data = xdg('XDG_STATE_HOME', '.local/state') / 'nookframe'
    target = xdg('XDG_CONFIG_HOME', '.config') / 'systemd/user' / unit
    launcher = home / 'start'
    current = home / 'current'
    legacy = legacy_root / '.local/start'
    home.mkdir(parents=True, exist_ok=True, mode=0o700)
    with (home / '.maintenance.lock').open('a') as lock, ExitStack() as markers:
        fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
        if launcher.exists() or launcher.is_symlink() or current.exists() or current.is_symlink():
            raise SystemExit('Native installation already exists. Use make update-native.')
        props = dict(line.split('=', 1) for line in systemctl(
            'show', unit, '-p', 'LoadState', '-p', 'ActiveState', '-p', 'FragmentPath',
            '-p', 'WorkingDirectory', '-p', 'ExecStart').splitlines())
        old_pid = 0
        if migrate:
            exec_start = props.get('ExecStart', '')
            direct = exec_start.startswith(f'{{ path={legacy} ; argv[]={legacy} ;')
            wrapper = (props.get('WorkingDirectory') == str(legacy_root)
                       and exec_start.startswith('{ path=/bin/bash ; argv[]=/bin/bash .local/start ;'))
            if (props.get('LoadState') != 'loaded' or props.get('ActiveState') not in ('active', 'inactive', 'failed')
                    or props.get('FragmentPath') != str(target) or not target.is_file()
                    or not (direct or wrapper) or not legacy.is_file()):
                raise SystemExit('Migration requires the checkout user unit and its original .local/start.')
            if props.get('ActiveState') == 'active':
                runtime = Path(os.environ['XDG_RUNTIME_DIR'])
                legacy_lock = markers.enter_context((runtime / 'nookframe-restart.lock').open('a'))
                fcntl.flock(legacy_lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
                old_pid = main_pid()
                if old_pid <= 0:
                    raise RuntimeError('Service has no running process to drain.')
            previous_link = os.readlink(target) if target.is_symlink() else None
            previous_unit = target.read_bytes()
            backup = target.with_suffix('.service.checkout-backup')
            if backup.exists() or backup.is_symlink():
                raise RuntimeError(f'Existing migration backup left unchanged: {backup}')
            # The old installer quotes this directory with Bash printf %q.
            old_cd = subprocess.check_output(['bash', '-c', 'printf "cd -- %q\\n" "$1"', '_', str(legacy_root)], text=True)
            original = legacy.read_text()
            relative_cd = 'cd -- "$(dirname -- "$0")/.."\n'
            lines = original.splitlines(keepends=True)
            matches = [line for line in lines if line in (old_cd, relative_cd)]
            if len(matches) != 1 or not original.endswith('exec node dist/server/main.js\n'):
                raise SystemExit('Custom launcher not migrated automatically. See docs/native-restart.md.')
            # Redirect code only; preserve paths into the original checkout's private data.
            text = original.replace(matches[0], f'legacy_dir={shlex.quote(str(legacy_root))}\ncd -- {shlex.quote(str(current))}\n', 1)
            text = text.replace('$PWD/.local/', '$legacy_dir/.local/')
            text = text.replace('exec node dist/server/main.js\n',
                                f'export PATH="$PWD/bin":{shlex.quote(str(node.parent))}:"$PATH"\n'
                                f'exec {shlex.quote(str(node))} dist/server/main.js\n')
        elif props.get('LoadState') != 'not-found' or target.exists() or target.is_symlink():
            raise SystemExit('Existing unit left unchanged. To migrate, see docs/native-restart.md.')
        elif legacy.exists() or legacy.is_symlink():
            raise SystemExit('A checkout launcher already exists. See docs/native-restart.md before installing.')

        path = f'{node.parent}:/usr/local/bin:/usr/bin:/bin'
        env_path = path.replace('\\', '\\\\').replace('"', '\\"').replace('%', '%%')
        service = Template((root / 'scripts' / unit).read_text()).substitute(
            install_dir=str(home).replace('%', '%%'), service_path=env_path)
        release = Path(subprocess.check_output(['bash', root / 'scripts/stage-native-release.sh',
                                               root, home / 'releases', npm,
                                               os.environ.get('NOOKFRAME_BUILD_REVISION', 'HEAD')], env=env, text=True).strip())
        if migrate:
            current_link = os.readlink(target) if target.is_symlink() else None
            if current_link != previous_link or target.read_bytes() != previous_unit:
                raise RuntimeError('Service unit changed during the build; not migrating.')
            if old_pid:
                print('Waiting for active chats to drain', flush=True)
                wait_ready(old_pid, legacy_root, markers, draining=True)
            if main_pid() != old_pid:
                raise RuntimeError('Service process changed during migration; not switching.')
        if migrate:
            if previous_link is not None:
                backup.symlink_to(previous_link)
            else:
                with backup.open('xb') as output:
                    output.write(previous_unit)
            launcher.write_text(text)
        else:
            subprocess.run(['bash', root / 'scripts/install-native.sh', *sys.argv[1:]], check=True,
                           env={**env, 'NOOKFRAME_PREPARE_RELEASE': str(release),
                                'NOOKFRAME_INSTALL_HOME': str(home), 'NOOKFRAME_INSTALL_DATA': str(data)})
        launcher.chmod(0o700)
        switch(current, release)
        target.parent.mkdir(parents=True, exist_ok=True)
        wrote_unit = False
        stopped_old = False
        try:
            if old_pid:
                systemctl('stop', unit)
                stopped_old = True
            if migrate:
                with TemporaryDirectory(prefix='.nookframe-unit-', dir=target.parent) as temp:
                    new_unit = Path(temp) / unit
                    new_unit.write_text(service)
                    new_unit.replace(target)  # Replace the link, never write through it.
                wrote_unit = True
            else:
                with target.open('x') as output:
                    wrote_unit = True
                    output.write(service)
            systemctl('daemon-reload')
            if systemctl('show', unit, '-p', 'WorkingDirectory', '--value') != str(home):
                raise RuntimeError('A unit override changed WorkingDirectory; inspect the drop-ins.')
            if 'argv[]=/bin/bash ./start ;' not in systemctl('show', unit, '-p', 'ExecStart', '--value'):
                raise RuntimeError('A unit override changed ExecStart; inspect the drop-ins.')
            if not migrate:
                systemctl('enable', unit)
            systemctl('start', unit)
            if old_pid:
                wait_ready(main_pid(), release, markers)
        except Exception:
            if wrote_unit:
                systemctl('stop', unit)
                if migrate:
                    backup.replace(target)
                else:
                    systemctl('disable', unit)
                    target.unlink()
                systemctl('daemon-reload')
            if stopped_old:
                systemctl('start', unit)
            if migrate and (backup.exists() or backup.is_symlink()):
                backup.unlink()
            current.unlink()
            launcher.unlink()
            raise
        print(f'Enabled and started {unit} from {current}. Check: systemctl --user status {unit}')


if __name__ == '__main__':
    try:
        install()
    except (OSError, RuntimeError, subprocess.CalledProcessError) as error:
        sys.exit(f'Native service installation failed: {error}')
