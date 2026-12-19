#!/bin/sh
# Bundles charter-fit into one file that runs with only `node` (22 or newer) present: dist/charter-fit.mjs.
set -eu
cd "$(dirname "$0")/.."
mkdir -p dist
npx esbuild src/fit/main.ts --bundle --platform=node --format=esm --target=node22 \
  --banner:js="import { createRequire as __fitRequire } from 'node:module'; const require = __fitRequire(import.meta.url);" \
  --outfile=dist/charter-fit.mjs
wc -c dist/charter-fit.mjs | awk '{ printf "dist/charter-fit.mjs: %d bytes\n", $1 }'
