#!/usr/bin/env bash
# Opt-in host packages; never called by the native app or service installer.
set -euo pipefail

dry_run=false
case "$#:${1:-}" in
  0:) ;;
  1:--dry-run) dry_run=true ;;
  *) echo 'Usage: bash scripts/install-native-tools.sh [--dry-run]' >&2; exit 2 ;;
esac

if [[ "$OSTYPE" == linux* ]] && command -v apt-get >/dev/null; then
  install=(apt-get install tmux jq ripgrep curl util-linux python-is-python3 python3-bs4)
elif [[ "$OSTYPE" == linux* ]] && command -v dnf >/dev/null; then
  # Accept Fedora's curl-minimal and util-linux-core providers too.
  install=(dnf install tmux jq ripgrep /usr/bin/curl /usr/bin/flock python3-beautifulsoup4)
else
  echo 'No supported host package manager (apt-get or dnf). Install tmux, jq, ripgrep, curl, flock, and Beautiful Soup 4 for Python 3 manually.' >&2
  exit 1
fi

if (( EUID != 0 )); then install=(sudo "${install[@]}"); fi
if $dry_run; then
  printf '%s\n' "${install[*]}"
  exit 0
fi
if (( EUID != 0 )) && ! command -v sudo >/dev/null; then
  echo 'Installing host packages requires sudo or an administrator.' >&2
  exit 1
fi
exec "${install[@]}"
