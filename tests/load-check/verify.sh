#!/usr/bin/env bash
set -euo pipefail

nacho-build --clean

log=$(mktemp)
fail() {
    echo "ERROR: $1" >&2
    cat "$log" >&2
    exit 1
}

status=0
nacho-build load-check --exclude broken-by-option.js >"$log" 2>&1 || status=$?
perl -pi -e 's/\e\[[0-9;]*m//g; s{\\}{/}g' "$log"

[ "$status" = 1 ] || fail "expected exit code 1, got $status"
grep -qE "^  base\.js: ReferenceError: Cannot access 'Base' before initialization" "$log" ||
    fail "expected base.js to fail when loaded first"
[ ! -e dist/esm/handwritten.d.js ] || fail "declaration files must not be transpiled"
[ -e dist/esm/handwritten.d.ts ] || fail "expected handwritten.d.ts to be copied to dist"
for module in derived index plain broken-by-config broken-by-option handwritten.d; do
    if grep -qE "^  $module\.js:" "$log"; then
        fail "$module.js must not be reported"
    fi
done

nacho-build load-check --exclude broken-by-option.js base.js >"$log" 2>&1 || fail "expected exit code 0 with base.js excluded"
