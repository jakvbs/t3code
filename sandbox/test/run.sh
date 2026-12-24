#!/bin/bash
set -euo pipefail

status=0
if [[ $OSTYPE == linux* ]]; then
  # Require the runner's completion marker even if a test exits its process with code zero.
  python3 -I -B - <<'PY' | grep -Fx 'Python suite completed' || status=1
from pathlib import Path
import unittest
suite = unittest.TestSuite()
for file in sorted(Path("sandbox/test").glob("test_*.py")):
    tests = unittest.defaultTestLoader.discover(str(file.parent), pattern=file.name)
    if not tests.countTestCases():
        raise SystemExit(f"No Python tests in {file}")
    suite.addTests(tests)
result = unittest.TextTestRunner().run(suite)
if result.testsRun and result.wasSuccessful() and not result.skipped and not result.expectedFailures:
    print("Python suite completed")
PY
fi
node - sandbox/test/*.test.mjs <<'JS' || status=1
const { run } = require("node:test");
const { spec } = require("node:test/reporters");
const { resolve } = require("node:path");
const files = process.argv.slice(2);
const incomplete = new Set(files.map((file) => resolve(file)));
const results = run({ files, timeout: 30_000 });
process.exitCode = 1;
let omitted = false;
// Skipped suites need not contribute to the summary's skipped count.
function check({ skip, todo }) {
  if (skip || todo) omitted = true;
}
results.on("test:pass", check);
results.on("test:fail", check);
results.on("test:summary", ({ file, success, counts }) => {
  if (file) {
    if (success && counts.passed) incomplete.delete(resolve(file));
    return;
  }
  for (const name of incomplete) console.error("Missing successful Node test run for", name);
  if (!incomplete.size && !omitted && success && counts.passed && !counts.skipped && !counts.todo)
    process.exitCode = 0;
});
results.compose(spec).pipe(process.stdout);
JS
exit "$status"
