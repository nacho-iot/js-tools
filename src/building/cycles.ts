/**
 * @license
 * Copyright 2022-2026 Greg Lauckhart <greg@lauckhart.com>
 * SPDX-License-Identifier: Apache-2.0
 */

const MAX_CYCLES = 1000;

import { Package } from "../util/package.js";
import { Progress } from "../util/progress.js";

import { dirname, relative, resolve } from "node:path";
import {
    ExportDeclaration,
    Expression,
    ImportDeclaration,
    isExportDeclaration,
    isExternalModuleReference,
    isImportDeclaration,
    isImportEqualsDeclaration,
    isNamedExports,
    isNamedImports,
    isStringLiteral,
    Node,
    SourceFile,
} from "typescript/ast";
import { API } from "typescript/sync";
import { std } from "../ansi-text/std.js";
import { ansi } from "../ansi-text/text-builder.js";

export async function reportCycles(pkg: Package, progress: Progress, api: API) {
    const cycles = await progress.run(pkg.name, () => identifyCycles(pkg, progress, api));
    if (cycles) {
        printCycles(pkg, cycles);
    }
}

async function identifyCycles(pkg: Package, progress: Progress, api: API) {
    const files = await pkg.glob("{src,test}/**/*.ts");

    const deps = {} as Record<string, string[]>;
    for (const filename of files) {
        progress.refresh();
        using parsed = api.createSourceFileFromFile(filename);
        deps[filename] = resolveDeps(pkg, filename, importsOf(parsed.sourceFile));
    }

    const cycles = findCycles(dependencyGraph(deps), MAX_CYCLES, () => progress.refresh());
    return cycles.length ? cycles : undefined;
}

/**
 * Module graph of one package.  A node is a source file; an edge is a load-time import of another source file of the
 * package.  Imports name the emitted `.js` file, so a dependency matches its `.ts` source as well.
 */
interface DependencyGraph {
    /** Node name for reports: the path the first incoming import used, else the source path. */
    names: string[];

    /** Distinct successors of each node. */
    edges: number[][];
}

function dependencyGraph(deps: Record<string, string[]>): DependencyGraph {
    const filenames = Object.keys(deps);
    const indexOf = new Map(filenames.map((filename, index) => [filename, index]));
    const names = [...filenames];
    const named = new Set<number>();

    const edges = filenames.map(filename => {
        const successors = new Set<number>();
        for (const dep of deps[filename]) {
            const target = indexOf.get(dep) ?? indexOf.get(dep.replace(/\.js$/, ".ts"));
            if (target === undefined) {
                continue;
            }
            successors.add(target);
            if (!named.has(target)) {
                named.add(target);
                names[target] = dep;
            }
        }
        return [...successors];
    });

    return { names, edges };
}

/**
 * Lists the elementary cycles of a graph with Johnson's algorithm, at most `limit` of them.  Each cycle starts at its
 * node with the lowest index.  Run time is O((nodes + edges) × (cycles + 1)).  The searches keep their own stacks, so
 * a large component cannot overflow the call stack.
 *
 * @see Donald B. Johnson, "Finding All the Elementary Circuits of a Directed Graph", SIAM J. Comput. 4(1), 1975
 */
function findCycles({ names, edges }: DependencyGraph, limit: number, onStep: () => void) {
    const cycles = Array<string[]>();
    const nodeCount = edges.length;
    const blocked = Array<boolean>(nodeCount).fill(false);
    const blockedBy = Array.from({ length: nodeCount }, () => new Set<number>());

    for (let from = 0; from < nodeCount && cycles.length < limit; ) {
        const next = lowestCyclicComponent(edges, from);
        if (next === undefined) {
            break;
        }
        for (const node of next.component) {
            blocked[node] = false;
            blockedBy[node].clear();
        }
        searchFrom(next.start, next.component);
        from = next.start + 1;
    }

    return cycles;

    /** Johnson's CIRCUIT procedure, with an explicit stack of path frames in place of recursion. */
    function searchFrom(start: number, component: Set<number>) {
        const path = [{ node: start, nextSuccessor: 0, found: false }];
        blocked[start] = true;

        while (path.length) {
            onStep();
            const frame = path[path.length - 1];
            const successors = edges[frame.node];

            if (frame.nextSuccessor < successors.length && cycles.length < limit) {
                const successor = successors[frame.nextSuccessor++];
                if (!component.has(successor)) {
                    continue;
                }
                if (successor === start) {
                    cycles.push(path.map(({ node }) => names[node]));
                    frame.found = true;
                } else if (!blocked[successor]) {
                    blocked[successor] = true;
                    path.push({ node: successor, nextSuccessor: 0, found: false });
                }
                continue;
            }

            path.pop();
            if (frame.found) {
                unblock(frame.node);
                const parent = path[path.length - 1];
                if (parent !== undefined) {
                    parent.found = true;
                }
            } else {
                for (const successor of successors) {
                    if (component.has(successor)) {
                        blockedBy[successor].add(frame.node);
                    }
                }
            }
        }
    }

    function unblock(node: number) {
        const pending = [node];
        while (pending.length) {
            const current = pending.pop()!;
            blocked[current] = false;
            for (const other of blockedBy[current]) {
                if (blocked[other]) {
                    pending.push(other);
                }
            }
            blockedBy[current].clear();
        }
    }
}

/**
 * Finds, among the nodes with an index of `from` or higher, the strongly connected component that contains a cycle and
 * has the lowest least node.  Uses Tarjan's algorithm with an explicit stack.
 */
function lowestCyclicComponent(edges: number[][], from: number) {
    const nodeCount = edges.length;
    const order = Array<number>(nodeCount).fill(-1);
    const lowLink = Array<number>(nodeCount).fill(0);
    const onStack = Array<boolean>(nodeCount).fill(false);
    const stack = Array<number>();
    let nextOrder = 0;
    let best: { start: number; component: Set<number> } | undefined;

    for (let root = from; root < nodeCount; root++) {
        if (order[root] !== -1) {
            continue;
        }
        const path = [{ node: root, nextSuccessor: 0 }];
        visit(root);

        while (path.length) {
            const frame = path[path.length - 1];
            const successors = edges[frame.node];
            if (frame.nextSuccessor < successors.length) {
                const successor = successors[frame.nextSuccessor++];
                if (successor < from) {
                    continue;
                }
                if (order[successor] === -1) {
                    visit(successor);
                    path.push({ node: successor, nextSuccessor: 0 });
                } else if (onStack[successor]) {
                    lowLink[frame.node] = Math.min(lowLink[frame.node], order[successor]);
                }
                continue;
            }

            path.pop();
            const parent = path[path.length - 1];
            if (parent !== undefined) {
                lowLink[parent.node] = Math.min(lowLink[parent.node], lowLink[frame.node]);
            }
            if (lowLink[frame.node] === order[frame.node]) {
                const component = new Set<number>();
                let member;
                do {
                    member = stack.pop()!;
                    onStack[member] = false;
                    component.add(member);
                } while (member !== frame.node);
                consider(component);
            }
        }
    }

    return best;

    function visit(node: number) {
        order[node] = lowLink[node] = nextOrder++;
        stack.push(node);
        onStack[node] = true;
    }

    function consider(component: Set<number>) {
        let start = nodeCount;
        for (const node of component) {
            start = Math.min(start, node);
        }
        if (component.size === 1 && !edges[start].includes(start)) {
            return;
        }
        if (best === undefined || start < best.start) {
            best = { start, component };
        }
    }
}

function printCycles(pkg: Package, cycles: string[][]) {
    std.out(ansi.red("Cycles detected:"), "\n");
    const src = pkg.resolve("src");
    for (const cycle of cycles) {
        std.out("  ", cycle.map(name => ansi.bright.blue(relative(src, name))).join(" → "), " ↩\n");
    }
    if (cycles.length >= MAX_CYCLES) {
        std.out(`\n${ansi.red(`Stopping search after max ${MAX_CYCLES} cycles`)}\n`);
    }
}

/**
 * Extract the module specifiers a file depends on at load time.  Type-only, deferred, dynamic and fully-elided
 * imports are excluded because none of them creates a load-time edge, so none can form a cycle.
 */
function importsOf(source: SourceFile) {
    const specifiers = Array<string>();

    function addSpecifier(node?: Expression) {
        if (node !== undefined && isStringLiteral(node)) {
            specifiers.push(node.text);
        }
    }

    function visit(node: Node) {
        if (isImportDeclaration(node)) {
            if (importsAtLoadTime(node)) {
                addSpecifier(node.moduleSpecifier);
            }
        } else if (isExportDeclaration(node)) {
            if (exportsAtLoadTime(node)) {
                addSpecifier(node.moduleSpecifier);
            }
        } else if (
            isImportEqualsDeclaration(node) &&
            !node.isTypeOnly &&
            isExternalModuleReference(node.moduleReference)
        ) {
            addSpecifier(node.moduleReference.expression);
        }

        node.forEachChild(visit);
    }

    source.forEachChild(visit);

    return specifiers;
}

function importsAtLoadTime(node: ImportDeclaration) {
    const clause = node.importClause;
    if (clause === undefined) {
        // Bare `import "x"` exists only for its side effects
        return true;
    }

    // `import type` is erased; `import defer` and `import source` do not evaluate the module at load time
    if (clause.phaseModifier !== undefined) {
        return false;
    }

    if (clause.name !== undefined) {
        return true;
    }

    const bindings = clause.namedBindings;
    if (bindings === undefined || !isNamedImports(bindings)) {
        return true;
    }

    // esbuild erases empty and all-type binding lists alike, so neither is a load-time edge
    return !bindings.elements.every(element => element.isTypeOnly);
}

function exportsAtLoadTime(node: ExportDeclaration) {
    if (node.isTypeOnly) {
        return false;
    }

    const clause = node.exportClause;
    if (clause === undefined || !isNamedExports(clause)) {
        return true;
    }

    return !clause.elements.every(element => element.isTypeOnly);
}

function resolveDeps(pkg: Package, sourceFilename: string, deps: string[]) {
    const dir = dirname(sourceFilename);
    const aliases = pkg.importAliases;
    const resolved = Array<string>();

    for (let dep of deps) {
        let base = dir;
        if (dep.startsWith("#")) {
            dep = aliases.rewrite(dep);
            base = pkg.path;
        }
        if (dep.startsWith("./") || dep.startsWith("../")) {
            resolved.push(resolve(base, dep));
        }
    }

    return resolved;
}
