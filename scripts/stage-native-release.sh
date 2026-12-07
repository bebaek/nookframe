#!/usr/bin/env bash
# Build a committed snapshot without touching the checkout or a running release.
set -euo pipefail
source_tree=${1:?}
releases=${2:?}
npm_bin=${3:?}
for tool in git tar node python3 make c++; do
  command -v "$tool" >/dev/null || { echo "Missing native build prerequisite: $tool" >&2; exit 1; }
done
node -e 'if (+process.versions.node.split(".")[0] < 24) throw new Error("Node.js 24+ required")'
"$npm_bin" --version >/dev/null || { echo 'Install Node.js 24+ with a working npm first.' >&2; exit 1; }
revision=$(git -C "$source_tree" rev-parse --verify "${4:-HEAD}^{commit}")
mkdir -p -- "$releases"
umask 077
stage=$(mktemp -d -- "$releases/${revision:0:12}.XXXXXXXX")
trap 'rm -rf -- "$stage"' EXIT
# Keep the build logs out of stdout, which returns only the staged path.
(
  git -C "$source_tree" archive "$revision" | tar -x -C "$stage"
  cd -- "$stage"
  "$npm_bin" ci --include=dev --ignore-scripts
  "$npm_bin" rebuild node-pty --foreground-scripts
  node --run build
  cp mail/README.md docs/mail.md
  cp calendar/README.md docs/calendar.md
  cp google/README.md docs/google.md
  # Installed skills refer to the release's own documentation and tooling.
  RELEASE_DIR="$stage" node --input-type=module -e '
    import { readdirSync, readFileSync, writeFileSync } from "node:fs";
    for (const dir of readdirSync("skills")) {
      const file = `skills/${dir}/SKILL.md`;
      writeFileSync(file, readFileSync(file, "utf8").replaceAll("/app/", `${process.env.RELEASE_DIR}/`));
    }
  '
  mkdir -p bin
  # The container wrappers use /app; make release-local versions for native sessions.
  for cli in mailctl calendarctl contactsctl googlectl filectl imagectl nookctl nookframe pi-mail-token; do
    printf '#!/bin/bash\ncd -- "$(dirname -- "$0")/.."\n' > "bin/$cli"
    awk '/^exec node / { sub("/app/", ""); print }' "scripts/$cli" >> "bin/$cli"
    chmod 700 "bin/$cli"
  done
) >&2
trap - EXIT
printf '%s\n' "$stage"
