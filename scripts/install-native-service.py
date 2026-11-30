"""Register a built checkout with the current account's systemd user manager."""
import os
from pathlib import Path
import subprocess
from string import Template
import sys


root = Path(__file__).resolve().parents[1]
unit = 'nookframe.service'
config = Path(os.environ.get('XDG_CONFIG_HOME') or Path.home() / '.config')
target = config / 'systemd/user' / unit


def systemctl(*args, capture=False):
    return subprocess.run(['systemctl', '--user', *args], check=True, text=True,
                          stdout=subprocess.PIPE if capture else None).stdout


def properties():
    output = systemctl('show', unit, '-p', 'LoadState', '-p', 'FragmentPath', capture=True)
    return dict(line.split('=', 1) for line in output.splitlines())


def install():
    if sys.platform != 'linux' or os.geteuid() == 0:
        raise SystemExit('Run from a Linux host terminal as your regular user (no sudo).')
    launcher = root / '.local/start'
    if not launcher.is_file() or not (root / 'dist/server/main.js').is_file():
        raise SystemExit('No built native installation. Run make install-native first.')
    checkout = str(root)
    if not checkout.isprintable() or checkout.endswith((' ', '\\')):
        raise SystemExit('Checkout path cannot be represented safely in WorkingDirectory.')
    if not config.is_absolute():
        raise SystemExit('XDG_CONFIG_HOME must be an absolute path.')

    # Use the real runtime selected by the installing shell, not a login-shell
    # PATH or a version-manager shim that might not work in the user manager.
    node = Path(subprocess.check_output(['node', '-p',
        'Number(process.versions.node.split(".")[0]) >= 24 ? process.execPath : ""'], text=True).removesuffix('\n'))
    if not node.is_absolute() or not node.is_file() or ':' in str(node.parent) or not str(node).isprintable():
        raise SystemExit('Select a Node.js 24+ runtime with a usable absolute path in your shell.')
    path = f'{node.parent}:/usr/local/bin:/usr/bin:/bin'
    env_path = path.replace('\\', '\\\\').replace('"', '\\"').replace('%', '%%')
    text = Template((root / 'scripts' / unit).read_text()).substitute(
        checkout=checkout.replace('%', '%%'), service_path=env_path)

    current = properties()
    if current.get('LoadState') != 'not-found' and (
        current.get('LoadState') != 'loaded' or current.get('FragmentPath') != str(target)
    ):
        raise SystemExit(f'Existing {unit} left unchanged: {current.get("FragmentPath") or current.get("LoadState")}')
    if target.is_symlink() or (target.exists() and (not target.is_file() or target.read_text() != text)):
        raise SystemExit(f'Existing unit left unchanged: inspect {target} before installing.')

    if 'export NOOKFRAME_PI_MODE=existing' in launcher.read_text().splitlines():
        subprocess.run([sys.executable, root / 'scripts/install-restart-helper.py'], check=True)
    target.parent.mkdir(parents=True, exist_ok=True)
    if not target.exists():
        with target.open('x') as output:
            output.write(text)
    systemctl('daemon-reload')
    current = properties()
    if current.get('LoadState') != 'loaded' or current.get('FragmentPath') != str(target):
        raise SystemExit(f'Systemd did not load {target}; refusing to enable {unit}.')
    systemctl('enable', '--now', unit)
    print(f'Enabled and started {unit}. Check: systemctl --user status {unit}')


if __name__ == '__main__':
    try:
        install()
    except (OSError, subprocess.CalledProcessError) as error:
        sys.exit(f'Native service installation failed: {error}')
