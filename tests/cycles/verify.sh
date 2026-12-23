#!/usr/bin/env bash
set -euo pipefail

nacho-build --clean

log=$(mktemp)
nacho-build cycles >"$log" 2>&1
perl -pi -e 's/\e\[[0-9;]*m//g; s{\\}{/}g' "$log"

fail() {
    echo "ERROR: $1" >&2
    cat "$log" >&2
    exit 1
}

grep -q "Load-time uses inside import cycles:" "$log" || fail "expected a load-time report"

# Each pair below is an import cycle in which the first module reads the second while it loads:
# mixed-g ⇄ mixed-h through an import that mixes type and value bindings
# extends-u ⇄ extends-v through `extends`
# local-w ⇄ local-x through a local function that runs at load time
# static-y ⇄ static-z through a static field
# barrel-p ⇄ barrel-q through a barrel that re-exports barrel-q
# uncovered-o ⇄ uncovered-p in test/, which no tsconfig includes
# parent-q ⇄ parent-r through a `../` import
# extstar-a ⇄ extstar-k through a barrel whose first `export *` names another package
# self-s reads its own namespace import
for pair in mixed-g:mixed-h extends-u:extends-v local-w:local-x static-y:static-z barrel-p:barrel-q \
    ../test/uncovered-o:../test/uncovered-p nested/parent-q:parent-r extstar-a:extstar-k self-s:self-s selfbar-a:selfbar-a nestbar-a:nestbar-k; do
    grep -qE "^  ${pair%%:*}\.js .* from ${pair##*:}\.js$" "$log" || fail "expected ${pair%%:*} to read ${pair##*:} at load time"
done

# Import cycles that are harmless: uses only inside functions (value-a ⇄ value-b), in instance fields
# (instance-i1 ⇄ instance-i2) and of hoisted function declarations (hoisted-f1 ⇄ hoisted-f2), also when renamed by a
# re-export (rename-a ⇄ rename-b) or anonymous (anon-a ⇄ anon-b).
# Import edges that do not exist at run time, each paired with a load-time read in the other direction:
# `import type` (type-c ⇄ type-d), `export type` (texp-k ⇄ texp-l, texp-m ⇄ texp-n), `import()` (lazy-e ⇄ lazy-f),
# `import {}` (empty-i ⇄ empty-j) and an import used only as a type (elided-s ⇄ elided-t).
for f in value-a value-b instance-i1 instance-i2 hoisted-f1 hoisted-f2 type-c type-d texp-k texp-l texp-m texp-n \
    lazy-e lazy-f empty-i empty-j elided-s elided-t barrel-index rename-a rename-b anon-a anon-b member-a member-b; do
    if grep -qE "^  $f\.js " "$log"; then
        fail "$f must not be reported"
    fi
done

grep -q "35 modules in 16 import cycle groups; 11 load-time uses inside them" "$log" || fail "unexpected summary"
if grep -qE "^  extstar-a\.js .* from extstar-index\.js$" "$log"; then
    fail "ext comes from another package and must not be reported"
fi
grep -qE "^    selfbar-a\.js → selfbar-index\.js → selfbar-a\.js$" "$log" || fail "expected the cycle through the barrel"
grep -qE "^    self-s\.js → self-s\.js$" "$log" || fail "expected the self-import cycle to be printed once"
