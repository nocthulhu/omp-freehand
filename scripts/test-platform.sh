#!/bin/sh
set -eu
platform=$(uname -s)
if [ "$platform" != "$1" ]; then
  echo "Expected $1, found $platform. Run this test on the target operating system." >&2
  exit 1
fi
uname -sm
node --version
omp --version
npm run typecheck
npm run format:check
npm test
out=$(mktemp -d)
trap 'rm -rf "$out"' EXIT
archive=$(npm pack --silent --pack-destination "$out")
node scripts/smoke-marketplace.mjs "$out/$archive"
