#!/usr/bin/env bash
set -euo pipefail

log=$(mktemp)
status=0
nacho-build load-check >"$log" 2>&1 || status=$?
[ "$status" = 1 ] && grep -q "no dist/esm; build first" "$log" && grep -q "No modules to load" "$log" || {
    echo "ERROR: expected load-check to fail before the build" >&2
    cat "$log" >&2
    exit 1
}

nacho-build --clean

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
grep -qE "^  never-settles\.js: top-level await did not settle$" "$log" || fail "expected never-settles.js to be reported"
grep -qE "^  noisy\.js: TypeError: noisy failed \(at .*noisy\.js:2" "$log" || fail "expected the error of noisy.js, not its output"
grep -qE "^  bad-link\.js: SyntaxError: .*missing.* \(at .*bad-link\.js" "$log" || fail "expected the link error of bad-link.js"
for module in derived index plain broken-by-config broken-by-option handwritten.d; do
    if grep -qE "^  $module\.js:" "$log"; then
        fail "$module.js must not be reported"
    fi
done

nacho-build load-check --exclude broken-by-option.js ./base.js never-settles.js noisy.js bad-link.js >"$log" 2>&1 || fail "expected exit code 0 with base.js excluded"

echo 'throw new Error("stale");' >dist/esm/handwritten.d.js
sleep 1
touch src/plain.ts
nacho-build >/dev/null
[ ! -e dist/esm/handwritten.d.js ] || fail "expected the build to remove a stale handwritten.d.js"
