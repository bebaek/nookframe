#!/usr/bin/env bash
# Build an existing, trusted checkout. Never downloads or executes remote scripts.
set -euo pipefail
cd -- "$(dirname -- "${BASH_SOURCE[0]}")/.."
mode=--token
pi_mode=existing
for arg in "$@"; do
  case "$arg" in
    --token|--local) mode="$arg" ;;
    --isolated) pi_mode=isolated ;;
    *) printf 'Usage: bash scripts/install-native.sh [--token|--local] [--isolated]\n' >&2; exit 2 ;;
  esac
done
if [[ "$pi_mode" == existing ]]; then
  pi_bin="${NOOKFRAME_PI_BIN:-$(command -v pi || true)}"
  if [[ -z "$pi_bin" ]]; then
    printf 'Pi not found. Install stable Pi 1.x (>=1.5.0) or set NOOKFRAME_PI_BIN; use --isolated for a separate profile.\n' >&2
    exit 1
  fi
fi
for tool in node npm python3 make c++; do
  command -v "$tool" >/dev/null || { printf 'Missing prerequisite: %s\n' "$tool" >&2; exit 1; }
done
node -e 'if (Number(process.versions.node.split(".")[0]) < 24) { console.error("Node.js 24+ required"); process.exit(1); }'
install_home=${NOOKFRAME_INSTALL_HOME:-$PWD/.local}
data=${NOOKFRAME_INSTALL_DATA:-$PWD/.local}
if [[ -e "$install_home/start" || -L "$install_home/start" ]]; then
  printf '.local/start already exists; inspect it before reinstalling. Nothing changed.\n' >&2
  exit 1
fi
if [[ -n ${NOOKFRAME_PREPARE_RELEASE:-} ]]; then
  cd -- "$NOOKFRAME_PREPARE_RELEASE"
else
  npm ci --include=dev --ignore-scripts
  npm rebuild node-pty --foreground-scripts
  npm run check
  npm run build
fi
if [[ "$pi_mode" == existing ]]; then
  NOOKFRAME_PI_BIN="$pi_bin" node --input-type=module -e 'import {existingPiRuntime} from "./dist/server/existing-pi.js"; existingPiRuntime(process.env);'
fi
umask 077
mkdir -p -- "$data/workspace" "$data/state" "$install_home"
if [[ "$pi_mode" == isolated ]]; then mkdir -p -- "$data/agent"; fi
if [[ "$mode" == --token && ! -e "$data/access-token" ]]; then
  node --input-type=module -e 'import {randomBytes} from "node:crypto"; import {writeFileSync} from "node:fs"; writeFileSync(process.argv[1], randomBytes(32).toString("hex"), {mode: 0o600, flag: "wx"});' "$data/access-token"
fi
launch_dir=$PWD
if [[ -n ${NOOKFRAME_PREPARE_RELEASE:-} ]]; then launch_dir=$install_home/current; fi
# %q safely quotes checkout paths, including spaces and shell metacharacters.
{
  printf '#!/usr/bin/env bash\nset -euo pipefail\ncd -- %q\n' "$launch_dir"
  if [[ -n ${NOOKFRAME_PREPARE_RELEASE:-} ]]; then printf 'export PATH="$PWD/bin:$PATH"\n'; fi
  printf 'export HOST=127.0.0.1\nexport PORT="${PORT:-3000}"\nexport PUBLIC_ORIGIN="http://localhost:$PORT"\nunset ALLOWED_ORIGINS\n'
  printf 'export NOOKFRAME_PI_MODE=%q\n' "$pi_mode"
  if [[ "$pi_mode" == isolated ]]; then
    printf 'export PI_CODING_AGENT_DIR=%q\n' "$data/agent"
  else
    printf 'if [[ -z "${NOOKFRAME_PI_BIN:-}" ]]; then export NOOKFRAME_PI_BIN=%q; fi\n' "$pi_bin"
    printf 'if [[ -z "${PI_CODING_AGENT_DIR:-}" ]]; then export PI_CODING_AGENT_DIR=%q; fi\n' "${PI_CODING_AGENT_DIR:-$HOME/.pi/agent}"
    if [[ -n "${PI_CODING_AGENT_SESSION_DIR:-}" ]]; then
      printf 'if [[ -z "${PI_CODING_AGENT_SESSION_DIR:-}" ]]; then export PI_CODING_AGENT_SESSION_DIR=%q; fi\n' "$PI_CODING_AGENT_SESSION_DIR"
    fi
  fi
  printf 'export STATE_DIR=%q\nif [[ -z "${WORKSPACE_DIR:-}" ]]; then export WORKSPACE_DIR=%q; fi\n' "$data/state" "$data/workspace"
  if [[ "$mode" == --local ]]; then
    printf 'export NOOKFRAME_LOCAL_ACCESS=1\nunset ACCESS_TOKEN_FILE\n'
  else
    printf 'export NOOKFRAME_LOCAL_ACCESS=0\nexport ACCESS_TOKEN_FILE=%q\n' "$data/access-token"
  fi
  printf 'exec node dist/server/main.js\n'
} > "$install_home/start"
chmod 700 "$install_home/start"
if [[ "$pi_mode" == isolated ]]; then
  printf '\nAfter install, log in with:\n  PI_CODING_AGENT_DIR=%q %q\n' "$data/agent" "$launch_dir/node_modules/.bin/pi"
else
  printf '\nUses your existing Pi profile and sessions (stable Pi 1.x >=1.5.0, official installer or npm). No separate login.\nWARNING: Close terminal Pi before opening a shared chat. Stop Nookframe before resuming it in Pi. Closing a browser tab is NOT a handoff.\n'
fi
if [[ -z ${NOOKFRAME_PREPARE_RELEASE:-} ]]; then printf '\nRun .local/start and open http://localhost:3000\n'; fi
if [[ "$mode" == --local ]]; then
  printf 'WARNING: Tokenless local access trusts all local users. Do not proxy, tunnel, or port-forward this listener.\n'
else
  printf 'Read %s privately in your editor for browser sign-in.\n' "$data/access-token"
fi
