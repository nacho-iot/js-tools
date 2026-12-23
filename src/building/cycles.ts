/**
 * @license
 * Copyright 2022-2026 Greg Lauckhart <greg@lauckhart.com>
 * SPDX-License-Identifier: Apache-2.0
 */

import { Package } from "../util/package.js";
import { Progress } from "../util/progress.js";

import { dirname, relative, resolve } from "node:path";
import { API } from "typescript/sync";
import { std } from "../ansi-text/std.js";
import { ansi } from "../ansi-text/text-builder.js";
import { analyzeModule, ImportBinding, LoadTimeUse } from "./module-analysis.js";

/** Stands for a module outside the package.  Such a module cannot import back into the package's cycles. */
const OUTSIDE = -1;

/**
 * Reports import cycles in which a module reads a binding of another module of the same cycle while it loads.
 *
 * In a cycle, one module of the cycle always starts loading before the others have finished.  Reading a binding of an
 * unfinished module throws a `ReferenceError` or yields `undefined`, depending on which module loads first.  Other
 * cycles appear only in a count.
 *
 * The report comes from reading the source and explains where a failure comes from.  It misses some load-time reads,
 * such as reads in callbacks run at load time, or reads of a module outside the cycle through a barrel inside it.
 * It does not see modules that depend on the side effects of another module.  `nacho-build load-check` finds load
 * failures by loading the built modules.
 */
export async function reportCycles(pkg: Package, progress: Progress, api: API) {
    const report = await progress.run(pkg.name, () => analyzeCycles(pkg, progress, api));
    if (report) {
        printReport(pkg, report);
    }
}

/** Module graph of one package.  A node is a source file; an edge is a load-time import of another source file. */
interface ModuleGraph {
    /** Node name for reports: the path the first incoming import used, else the source path. */
    names: string[];

    /** Distinct successors of each node. */
    edges: number[][];

    /** Per node, each imported local binding with the node it is imported from. */
    bindingTargets: Map<string, { target: number; binding: ImportBinding }>[];

    exports: ResolvedExports[];

    loadTimeUses: LoadTimeUse[][];
}

/** Exports of a node with every specifier resolved to a node, or to {@link OUTSIDE}. */
interface ResolvedExports {
    declared: Set<string>;
    functions: Set<string>;
    forwarded: { exported: string; target: number; imported: string }[];
    stars: number[];
}

/** Load-time reads of one module from another module of the same cycle. */
interface CycleRisk {
    from: number;
    to: number;
    uses: LoadTimeUse[];

    /** The shortest import cycle through both modules, starting and ending at `from`. */
    cycle: number[];
}

interface CycleReport {
    graph: ModuleGraph;
    risks: CycleRisk[];
    /** Groups of modules that import each other, directly or through other modules of the group. */
    groupCount: number;
    moduleCount: number;
}

async function analyzeCycles(pkg: Package, progress: Progress, api: API): Promise<CycleReport | undefined> {
    const files = await pkg.glob("{src,test}/**/*.ts");
    const graph = moduleGraph(pkg, files, api, () => progress.refresh());
    const componentIds = stronglyConnectedComponents(graph.edges);

    const members = new Map<number, number[]>();
    componentIds.forEach((id, node) => members.set(id, [...(members.get(id) ?? []), node]));
    const cyclic = [...members.values()].filter(
        nodes => nodes.length > 1 || graph.edges[nodes[0]].includes(nodes[0]),
    );
    if (!cyclic.length) {
        return undefined;
    }

    const inCycle = new Set(cyclic.flat());
    const risks = Array<CycleRisk>();
    for (let from = 0; from < graph.names.length; from++) {
        progress.refresh();
        const usesByTarget = new Map<number, LoadTimeUse[]>();
        for (const use of graph.loadTimeUses[from]) {
            const imported = graph.bindingTargets[from].get(use.name);
            if (imported === undefined) {
                continue;
            }
            const definer = definerOf(graph, imported.target, imported.binding.imported) ?? {
                node: imported.target,
                name: imported.binding.imported,
            };
            const to = definer.node;
            if (to === OUTSIDE || componentIds[to] !== componentIds[from]) {
                continue;
            }
            if (use.kind === "reads" && graph.exports[to].functions.has(definer.name)) {
                continue;
            }
            if (to === from && !inCycle.has(from)) {
                continue;
            }
            usesByTarget.set(to, [...(usesByTarget.get(to) ?? []), use]);
        }
        for (const [to, uses] of usesByTarget) {
            const cycle =
                from === to
                    ? shortestCycleThrough(graph.edges, from, componentIds)
                    : [
                          ...shortestPath(graph.edges, from, to, componentIds),
                          ...shortestPath(graph.edges, to, from, componentIds).slice(1),
                      ];
            risks.push({ from, to, uses, cycle });
        }
    }

    return {
        graph,
        risks,
        groupCount: cyclic.length,
        moduleCount: cyclic.reduce((count, nodes) => count + nodes.length, 0),
    };
}

function moduleGraph(pkg: Package, files: string[], api: API, onStep: () => void): ModuleGraph {
    const indexOf = new Map(files.map((filename, index) => [filename, index]));
    const names = [...files];
    const named = new Set<number>();
    const edges = Array<number[]>();
    const bindingTargets = Array<Map<string, { target: number; binding: ImportBinding }>>();
    const exports = Array<ResolvedExports>();
    const loadTimeUses = Array<LoadTimeUse[]>();

    for (const filename of files) {
        onStep();
        using parsed = api.createSourceFileFromFile(filename);
        const analysis = analyzeModule(parsed.sourceFile);
        const successors = new Set<number>();
        const targets = new Map<string, { target: number; binding: ImportBinding }>();

        for (const { specifier, bindings } of analysis.imports) {
            const target = targetOf(filename, specifier);
            for (const binding of bindings) {
                targets.set(binding.local, { target, binding });
            }
            if (target !== OUTSIDE) {
                successors.add(target);
            }
        }

        const { declared, functions, forwarded, stars } = analysis.exports;
        exports.push({
            declared,
            functions,
            forwarded: forwarded.map(({ exported, specifier, imported }) => ({
                exported,
                target: targetOf(filename, specifier),
                imported,
            })),
            stars: stars.map(specifier => targetOf(filename, specifier)),
        });

        edges.push([...successors]);
        bindingTargets.push(targets);
        loadTimeUses.push(analysis.loadTimeUses);
    }

    return { names, edges, bindingTargets, exports, loadTimeUses };

    function targetOf(filename: string, specifier: string) {
        const dep = resolveDep(pkg, filename, specifier);
        const target = dep === undefined ? undefined : (indexOf.get(dep) ?? indexOf.get(dep.replace(/\.js$/, ".ts")));
        if (dep === undefined || target === undefined) {
            return OUTSIDE;
        }
        if (!named.has(target)) {
            named.add(target);
            names[target] = dep;
        }
        return target;
    }
}

/**
 * Follows re-exports from `node` to the node that defines the export `name`, and the name it has there.  The node
 * is {@link OUTSIDE} for a definition outside the package.  Returns `undefined` when no definition is found.  A
 * namespace (`*`) stops at the node it names.
 */
function definerOf(
    graph: ModuleGraph,
    node: number,
    name: string,
    seen = new Set<string>(),
): { node: number; name: string } | undefined {
    if (node === OUTSIDE || name === "*") {
        return { node, name };
    }
    const key = `${node} ${name}`;
    if (seen.has(key)) {
        return undefined;
    }
    seen.add(key);

    const exports = graph.exports[node];
    if (exports.declared.has(name)) {
        return { node, name };
    }
    for (const { exported, target, imported } of exports.forwarded) {
        if (exported === name) {
            return definerOf(graph, target, imported, seen);
        }
    }
    let outside = exports.stars.includes(OUTSIDE);
    for (const star of exports.stars) {
        if (star === OUTSIDE) {
            continue;
        }
        const definer = definerOf(graph, star, name, seen);
        if (definer?.node === OUTSIDE) {
            outside = true;
        } else if (definer !== undefined) {
            return definer;
        }
    }
    return outside ? { node: OUTSIDE, name } : undefined;
}

/** Resolves a specifier to an absolute path if it names a file of this package. */
function resolveDep(pkg: Package, sourceFilename: string, specifier: string) {
    let base = dirname(sourceFilename);
    if (specifier.startsWith("#")) {
        specifier = pkg.importAliases.rewrite(specifier);
        base = pkg.path;
    }
    if (specifier.startsWith("./") || specifier.startsWith("../")) {
        return resolve(base, specifier);
    }
}

/** Tarjan's algorithm with an explicit stack.  Returns the component id of each node. */
function stronglyConnectedComponents(edges: number[][]) {
    const nodeCount = edges.length;
    const order = Array<number>(nodeCount).fill(-1);
    const lowLink = Array<number>(nodeCount).fill(0);
    const componentIds = Array<number>(nodeCount).fill(-1);
    const onStack = Array<boolean>(nodeCount).fill(false);
    const stack = Array<number>();
    let nextOrder = 0;
    let nextComponent = 0;

    for (let root = 0; root < nodeCount; root++) {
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
                let member;
                do {
                    member = stack.pop()!;
                    onStack[member] = false;
                    componentIds[member] = nextComponent;
                } while (member !== frame.node);
                nextComponent++;
            }
        }
    }

    return componentIds;

    function visit(node: number) {
        order[node] = lowLink[node] = nextOrder++;
        stack.push(node);
        onStack[node] = true;
    }
}

/** Shortest import cycle that starts and ends at `node`, within its strongly connected component. */
function shortestCycleThrough(edges: number[][], node: number, componentIds: number[]) {
    if (edges[node].includes(node)) {
        return [node, node];
    }
    const paths = edges[node]
        .filter(successor => componentIds[successor] === componentIds[node])
        .map(successor => shortestPath(edges, successor, node, componentIds));
    return [node, ...paths.reduce((shortest, path) => (path.length < shortest.length ? path : shortest))];
}

/** Shortest import path from `from` to `to` within their strongly connected component, both ends included. */
function shortestPath(edges: number[][], from: number, to: number, componentIds: number[]) {
    const previous = new Map<number, number>([[from, from]]);
    const pending = [from];
    for (let index = 0; index < pending.length && !previous.has(to); index++) {
        for (const successor of edges[pending[index]]) {
            if (componentIds[successor] === componentIds[from] && !previous.has(successor)) {
                previous.set(successor, pending[index]);
                pending.push(successor);
            }
        }
    }

    const path = [to];
    while (path[0] !== from) {
        path.unshift(previous.get(path[0])!);
    }
    return path;
}

function printReport(pkg: Package, { graph, risks, groupCount, moduleCount }: CycleReport) {
    const src = pkg.resolve("src");
    const name = (node: number) => relative(src, graph.names[node]);

    if (risks.length) {
        std.out(ansi.red("Load-time uses inside import cycles:"), "\n");
        for (const { from, to, uses, cycle } of risks) {
            const firstLines = new Map<string, LoadTimeUse>();
            for (const use of uses) {
                if (!firstLines.has(use.name)) {
                    firstLines.set(use.name, use);
                }
            }
            const what = [...firstLines.values()].map(({ name, kind, line }) => `${kind} ${name} (line ${line})`);
            std.out("  ", ansi.bright.blue(name(from)), " ", what.join(", "), " from ", ansi.bright.blue(name(to)), "\n");
            std.out("    ", cycle.map(node => name(node)).join(" → "), "\n");
        }
    }

    std.out(
        ansi.dim(
            `${moduleCount} modules in ${groupCount} import cycle ${groupCount === 1 ? "group" : "groups"}; ` +
                `${risks.length} load-time ${risks.length === 1 ? "use" : "uses"} inside them`,
        ),
        "\n",
    );
}
