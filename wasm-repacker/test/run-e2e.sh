#!/bin/sh
# usage: test/run-e2e.sh <GTA_DIR> <out.cdi> [forDisc] [modDir]
# env: PLAYWRIGHT_DIR (node_modules containing playwright-core), CHROME (browser binary)
cd "$(dirname "$0")/.." && exec node test/e2e.mjs "$@"
