#!/usr/bin/env bash
# Local compatibility check using previously obtained Linux runtime and a real Nitro artifact.
set -euo pipefail
[[ $# == 2 && -f "$1" && -f "$2" ]]
repo=$(cd "$(dirname "$0")/.." && pwd)
scratch=$(mktemp -d /tmp/wiki-release-archive-test.XXXXXXXX)
trap '[[ "$scratch" == /tmp/wiki-release-archive-test.* ]] && rm -rf -- "$scratch"' EXIT
tar -xJf "$1" -C "$scratch"
mkdir "$scratch/app"
tar -xzf "$2" -C "$scratch/app"
runtime=("$scratch"/node-*/bin/node)
[[ ${#runtime[@]} == 1 && -x "${runtime[0]}" ]]
cd "$repo"
"${runtime[0]}" --test tests/*.test.mjs
"${runtime[0]}" bin/build-candidate.mjs inspect-app "$scratch/app/.output"
tar --dereference --hard-dereference -czf "$scratch/checked.tgz" -C "$scratch/app" .output
tar -tvzf "$scratch/checked.tgz" | awk 'substr($0,1,1)!="-" && substr($0,1,1)!="d" {bad=1} END{exit bad}'
printf 'Portable Linux artifact: '
du -h "$scratch/checked.tgz" | cut -f1
