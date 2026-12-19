"""Preview native retention, or run after readiness under the updater's lock."""
import argparse
import fcntl
import os
from pathlib import Path
import re
import shutil
import subprocess
import tempfile


def release(path):
    if not re.fullmatch(r'[0-9a-f]{12}\.[a-zA-Z0-9]{8}', path.name):
        return False
    info = path.lstat()
    if path.is_symlink() or not path.is_dir() or info.st_uid != os.getuid() or info.st_mode & 0o077:
        return False
    if any(os.path.lexists(path / name) for name in ('.local', '.git', '.env')):
        return False
    for name in ('bin/nookframe', 'dist/server/main.js', 'dist/web/index.html', 'scripts/stage-native-release.sh'):
        file = path / name
        if not file.is_file() or file.resolve() != file:
            return False
    return True


def busy(path):
    # Do not cross mount points (including bind mounts) or remove a user's live cwd/open files.
    for line in Path('/proc/self/mountinfo').read_text().splitlines():
        mount = re.sub(r'\\([0-7]{3})', lambda m: chr(int(m[1], 8)), line.split()[4])
        if Path(mount).is_relative_to(path):
            return True
    for proc in Path('/proc').glob('[0-9]*'):
        try:
            if proc.stat().st_uid != os.getuid():
                continue
            for link in (proc / 'cwd', proc / 'exe', *(proc / 'fd').iterdir()):
                try:
                    if Path(os.readlink(link)).is_relative_to(path):
                        return True
                except (FileNotFoundError, PermissionError):
                    continue  # Closed descriptor or restricted process.
        except (FileNotFoundError, PermissionError):
            continue
    return False


def check_active(home, active):
    pid = subprocess.check_output(['systemctl', '--user', 'show', 'nookframe.service', '-p', 'MainPID', '--value'], text=True).strip()
    current = home / 'current'
    if not (pid.isdecimal() and current.is_symlink() and current.resolve(strict=True) == active
            and Path(f'/proc/{pid}/cwd').resolve(strict=True) == active):
        raise SystemExit('Current release and running service must agree')


def retain(home, previous=None):
    root = home / 'releases'
    active = (home / 'current').resolve(strict=True)
    if root.resolve() != root or active.parent != root or not release(active):
        raise SystemExit('Unexpected native release layout')
    check_active(home, active)
    history = home / '.release-history'
    known = history.read_text().splitlines() if history.exists() else []
    candidates = sorted((p for p in root.iterdir() if release(p)), key=lambda p: p.stat().st_mtime_ns, reverse=True)
    # Never let a newer failed build displace a previously healthy rollback.
    order = [active]
    if previous is not None:
        if previous not in candidates or previous == active:
            raise SystemExit('Unexpected previous release')
        order.append(previous)
    order.extend(root / name for name in known if root / name in candidates)
    confirmed = list(dict.fromkeys(order))[:3]
    if previous is not None:
        with tempfile.NamedTemporaryFile('w', dir=home, delete=False) as file:
            file.writelines(p.name + '\n' for p in confirmed)
        os.replace(file.name, history)
    # Bootstrap only from builds older than the oldest known healthy server.
    cutoff = confirmed[-1].stat().st_mtime_ns
    older = [p for p in candidates if p.stat().st_mtime_ns < cutoff and not os.path.lexists(p / '.keep')]
    keep = set(list(dict.fromkeys(confirmed + older + candidates))[:3])
    for path in candidates:
        if path in keep or os.path.lexists(path / '.keep') or busy(path):
            print('Keeping', path.name)
        elif previous is None:
            print('Would remove', path.name)
        else:
            check_active(home, active)
            if not shutil.rmtree.avoids_symlink_attacks or not release(path) or os.path.lexists(path / '.keep'):
                raise SystemExit('Unsafe release removal')
            shutil.rmtree(path)
            print('Removed', path.name)


if __name__ == '__main__':
    parser = argparse.ArgumentParser()
    parser.add_argument('home', type=Path)
    mode = parser.add_mutually_exclusive_group(required=True)
    mode.add_argument('--dry-run', action='store_true')
    mode.add_argument('--after-update', type=Path, metavar='PREVIOUS')
    args = parser.parse_args()
    home = args.home.resolve(strict=True)
    lock = home / '.maintenance.lock'
    if args.dry_run:
        with lock.open('r') as handle:
            fcntl.flock(handle, fcntl.LOCK_SH | fcntl.LOCK_NB)
            retain(home)
    else:
        if not os.path.samestat(os.fstat(9), lock.stat()):
            raise SystemExit('Missing updater lock')
        fcntl.flock(9, fcntl.LOCK_EX | fcntl.LOCK_NB)
        retain(home, args.after_update)
