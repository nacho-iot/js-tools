#!/usr/bin/env bash
set -euo pipefail

# LAYERS layers of WIDTH modules, each importing every module of the next layer, give WIDTH^LAYERS import paths
# but only one cycle: last ⇄ loop.  The analysis must not walk every path.
LAYERS=18
WIDTH=3
for ((layer = 0; layer < LAYERS; layer++)); do
    for ((i = 0; i < WIDTH; i++)); do
        file="src/l${layer}-${i}.ts"
        : >"$file"
        if ((layer + 1 < LAYERS)); then
            for ((j = 0; j < WIDTH; j++)); do
                echo "import \"./l$((layer + 1))-${j}.js\";" >>"$file"
            done
        else
            echo 'import "./last.js";' >>"$file"
        fi
        echo "export const l${layer}_${i} = 1;" >>"$file"
    done
done
printf 'import { loop } from "./loop.js";\nexport const last = 1;\nexport function readLoop() {\n    return loop;\n}\n' >src/last.ts
printf 'import { last } from "./last.js";\nexport const loop = last;\n' >src/loop.ts
printf 'export * from "./l0-0.js";\n' >src/index.ts

nacho-build --clean

log=$(mktemp)
LIMIT=60
nacho-build cycles >"$log" 2>&1 &
search=$!
for ((second = 0; second < LIMIT; second++)); do
    kill -0 "$search" 2>/dev/null || break
    sleep 1
done
if kill -0 "$search" 2>/dev/null; then
    kill "$search"
    echo "ERROR: cycle search did not finish within ${LIMIT}s" >&2
    exit 1
fi
wait "$search"
perl -pi -e 's/\e\[[0-9;]*m//g; s{\\}{/}g' "$log"

if ! grep -q "2 modules in 1 import cycle group; 1 load-time use inside them" "$log" ||
    ! grep -qE "^  loop\.js reads last .* from last\.js$" "$log"; then
    echo "ERROR: expected only loop.js to read last.js at load time" >&2
    cat "$log" >&2
    exit 1
fi
