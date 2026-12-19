#!/bin/sh
# Bundles charter-resident into one file that runs with only `node` (22 or newer) present: dist/charter-resident.mjs.
# The createRequire banner lets a bundled CommonJS dependency call require().
set -eu
cd "$(dirname "$0")/.."
mkdir -p dist
npx esbuild src/resident/main.ts --bundle --platform=node --format=esm --target=node22 \
  --banner:js="import { createRequire as __cr } from 'node:module'; const require = __cr(import.meta.url);" \
  --outfile=dist/charter-resident.mjs
wc -c dist/charter-resident.mjs | awk '{ printf "dist/charter-resident.mjs: %d bytes\n", $1 }'
