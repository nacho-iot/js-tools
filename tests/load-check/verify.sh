#!/usr/bin/env bash
set -euo pipefail

log=$(mktemp)
status=0
nacho-build load-check >"$log" 2>&1 || status=$?
[ "$status" = 1 ] && grep -q "no dist/esm; build first" "$log" || {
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
started=$SECONDS
nacho-build load-check --exclude broken-by-option.js >"$log" 2>&1 || status=$?
elapsed=$((SECONDS - started))
perl -pi -e 's/\e\[[0-9;]*m//g; s{\\}{/}g' "$log"

[ "$status" = 1 ] || fail "expected exit code 1, got $status"
grep -qE "^  base\.js: ReferenceError: Cannot access 'Base' before initialization" "$log" ||
    fail "expected base.js to fail when loaded first"
[ ! -e dist/esm/handwritten.d.js ] || fail "declaration files must not be transpiled"
[ -e dist/esm/handwritten.d.ts ] || fail "expected handwritten.d.ts to be copied to dist"
grep -qE "^  never-settles\.js: top-level await did not settle$" "$log" || fail "expected never-settles.js to be reported"
grep -qE "^  noisy\.js: TypeError: noisy failed \(at .*src/noisy\.ts:2" "$log" || fail "expected the error of noisy.js, not its output"
grep -qE "^  bad-link\.js: SyntaxError: .*'missing'" "$log" || fail "expected the link error of bad-link.js"
grep -qE "^  exits\.js: exited during load with code 3$" "$log" || fail "expected the exit code of exits.js"
grep -qE "^  late\.js: Error: late failure \(at .*late-lib/index\.js" "$log" || fail "expected the late error of late.js"
grep -qE "^  raw\.mjs: Error: raw\.mjs fails" "$log" || fail "expected raw.mjs to be loaded"
grep -qE "^  race\.js: Error: during load" "$log" || fail "expected race.js to keep its failure"
grep -qE "^  uses-require\.mjs: ReferenceError: require is not defined" "$log" || fail "expected require to be undefined in ESM"
[ "$elapsed" -lt 20 ] || fail "a subprocess holding stderr must not delay load-check (took $elapsed s)"
grep -qE "^  chatty\.mjs: Error: chatty failed" "$log" || fail "expected the report of chatty.mjs after 1 MB of output"
for module in derived index plain broken-by-config broken-by-option handwritten.d spawner; do
    if grep -qE "^  $module\.m?js:" "$log"; then
        fail "$module.js must not be reported"
    fi
done

nacho-build load-check --exclude broken-by-option.js ./base.js never-settles.js noisy.js bad-link.js exits.js late.js raw.mjs race.js uses-require.mjs chatty.mjs >"$log" 2>&1 || fail "expected exit code 0 with base.js excluded"

echo 'throw new Error("stale");' >dist/esm/handwritten.d.js
sleep 1
touch src/plain.ts
nacho-build >/dev/null
[ ! -e dist/esm/handwritten.d.js ] || fail "expected the build to remove a stale handwritten.d.js"
