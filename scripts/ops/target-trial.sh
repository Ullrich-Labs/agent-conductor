#!/usr/bin/env bash
set -euo pipefail

if (( EUID == 0 )); then
  printf 'Run the trial as a regular user.\n' >&2
  exit 1
fi

script_dir=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)
trial_dir=$(realpath -- "$(mktemp -d "${TMPDIR:-/tmp}/sqlite-target-trial.XXXXXXXX")")

cleanup() {
  local status=$?
  cd -- "$script_dir"
  if ! rm -rf -- "$trial_dir" || [[ -e "$trial_dir" ]]; then
    printf 'Failed to remove the trial directory.\n' >&2
    exit 1
  fi
  printf 'Trial directory removed.\n'
  exit "$status"
}
trap cleanup EXIT
trap 'exit 129' HUP
trap 'exit 130' INT
trap 'exit 143' TERM

printf 'Node %s, npm %s, %s, regular user\n' "$(node --version)" "$(npm --version)" "$(uname -sm)"
cd -- "$trial_dir"
cp -- "$script_dir/target-trial.mjs" ./service.mjs
node --check service.mjs
printf 'Staged service passed the Node syntax check.\n'
timeout 30s node service.mjs node:sqlite

node_dir=$(node -p 'require("node:path").resolve(process.execPath, "../..")')
if [[ ! -f "$node_dir/include/node/node.h" ]]; then
  printf 'Native build requires headers beside the selected Node installation.\n' >&2
  exit 1
fi

printf '{"private":true}\n' > package.json
printf 'Building better-sqlite3@13.2.0 from source.\n'
TMPDIR="$trial_dir" timeout 60s npm install --registry=https://registry.npmjs.org \
  --cache="$trial_dir/npm-cache" --userconfig="$trial_dir/npm-userrc" \
  --globalconfig="$trial_dir/npm-globalrc" --no-audit --no-fund --no-update-notifier \
  --ignore-scripts --save-exact better-sqlite3@13.2.0
npm_cli=$(readlink -f -- "$(command -v npm)")
node_gyp=$(node -p 'require.resolve("node-gyp/bin/node-gyp.js", { paths: [process.argv[1]] })' \
  "$(dirname -- "$npm_cli")")
(
  cd node_modules/better-sqlite3
  TMPDIR="$trial_dir" timeout 180s node "$node_gyp" rebuild --release \
    --force_build=1 --nodedir="$node_dir" --jobs=2
)
test -f node_modules/better-sqlite3/build/Release/better_sqlite3.node
timeout 30s node service.mjs better-sqlite3
