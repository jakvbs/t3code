#!/bin/bash
set -euo pipefail

status=0
if [[ $OSTYPE == linux* ]]; then
  python3 -I -B - <<'PY' || status=1
import sys, unittest
suite = unittest.defaultTestLoader.discover("sandbox/test", pattern="test_*.py")
result = unittest.TextTestRunner().run(suite)
sys.exit(0 if result.testsRun and result.wasSuccessful() and not result.skipped else 1)
PY
fi
node - sandbox/test/*.test.mjs <<'JS' || status=1
const { run } = require("node:test");
const { spec } = require("node:test/reporters");
const results = run({ files: process.argv.slice(2) });
process.exitCode = 1;
results.on("test:summary", ({ file, success, counts }) => {
  if (!file && success && counts.passed && !counts.skipped && !counts.todo) process.exitCode = 0;
});
results.compose(spec).pipe(process.stdout);
JS
exit "$status"
