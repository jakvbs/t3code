#!/bin/bash
set -euo pipefail

status=0
if [[ $OSTYPE == linux* ]]; then
  python3 -I -B -m unittest discover -s sandbox/test -p 'test_*.py' || status=1
fi
node --test sandbox/test/*.test.mjs || status=1
exit "$status"
