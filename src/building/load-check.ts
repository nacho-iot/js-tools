/**
 * @license
 * Copyright 2022-2026 Greg Lauckhart <greg@lauckhart.com>
 * SPDX-License-Identifier: Apache-2.0
 */

import { Minimatch } from "minimatch";
import { spawn } from "node:child_process";
import { availableParallelism } from "node:os";
import { relative } from "node:path";
import { pathToFileURL } from "node:url";
import { std } from "../ansi-text/std.js";
import { ansi } from "../ansi-text/text-builder.js";
import { isDirectory, posixPath } from "../util/file.js";
import { Package } from "../util/package.js";
import { Progress } from "../util/progress.js";

const LOAD_TIMEOUT_MS = 60_000;

/** Characters of stderr kept per child.  The report is the last line the child writes, so the tail always holds it. */
const STDERR_TAIL = 64 * 1024;

/** How long to wait for the rest of stderr after the child exited. */
const STDERR_DRAIN_MS = 1_000;

/** Prefixes the line on which the child process reports why its module failed to load. */
const REPORT_MARKER = "@@nacho-load-check@@";

/**
 * Runs in the child process and reports a failure as JSON on a marked stderr line, so output of the module itself does
 * not mix with it.  The report is flushed before the process exits.
 *
 * | Child event                              | Reported                          |
 * |------------------------------------------|-----------------------------------|
 * | `import()` rejects                       | the error                         |
 * | an error is thrown or a promise rejected | the first such error              |
 * | the event loop empties before `import()` | the top-level await did not settle |
 * | the module calls `process.exit()`        | the exit code                     |
 */
const LOAD_SCRIPT = `
let reported = false;
const report = (message, location, code = 1) => {
    if (reported) {
        return;
    }
    reported = true;
    process.stderr.write("\\n${REPORT_MARKER}" + JSON.stringify({ message, location }) + "\\n", () => process.exit(code));
};
const describe = error => {
    const stack = String(error instanceof Error ? error.stack : "").split("\\n").map(line => line.trim());
    const location =
        stack.find(line => line.startsWith("at ") && !line.includes("node:")) ??
        stack.find(line => line.startsWith("file://"));
    return [error instanceof Error ? error.name + ": " + error.message : String(Object(error)), location?.replace(/^at /, "")];
};
process.on("uncaughtException", error => report(...describe(error)));
process.on("unhandledRejection", error => report(...describe(error)));
process.on("beforeExit", () => report("top-level await did not settle"));
process.on("exit", code => {
    if (!reported) {
        process.stderr.write("\\n${REPORT_MARKER}" + JSON.stringify({ message: "exited during load with code " + code }) + "\\n");
        process.exitCode = code === 0 ? 1 : code;
    }
});
import(process.argv[1]).then(
    () => {
        if (!reported) {
            reported = true;
            process.exit(0);
        }
    },
    error => report(...describe(error)),
);`;

/** The modules of one package that `nacho-build load-check` loads. */
export interface LoadCheckTarget {
    pkg: Package;
    dist: string;
    modules: string[];

    /** Set when the package has ESM support but no `dist/esm`, which fails the check. */
    unbuilt?: boolean;
}

interface LoadFailure {
    module: string;
    message: string;
}

/**
 * Selects the modules of {@link pkg} for {@link checkModuleLoading}, or returns the reason the package is skipped.
 *
 * Skips a package without ESM support, a package whose `nacho.loadCheck` is `false`, and a private package or a package
 * that is not a library unless `nacho.loadCheck` is an object.
 *
 * @param exclude glob patterns, relative to `dist/esm`, of modules that cannot load outside their runtime, such as test
 * helpers that use test runner globals; added to the package's own `nacho.loadCheck.exclude`
 */
export async function loadCheckTargetOf(pkg: Package, exclude: string[]): Promise<LoadCheckTarget | string> {
    const settings = pkg.json.nacho?.loadCheck;
    if (settings === false) {
        return "nacho.loadCheck is false";
    }
    if (settings === undefined && pkg.json.private) {
        return "private package without nacho.loadCheck";
    }
    if (settings === undefined && !pkg.isLibrary) {
        return "not a library and no nacho.loadCheck";
    }
    if (!pkg.supportsEsm) {
        return "no ESM build";
    }
    const dist = pkg.resolve("dist/esm");
    if (!isDirectory(dist)) {
        return { pkg, dist, modules: [], unbuilt: true };
    }

    const excluded = [...exclude, ...(settings?.exclude ?? [])].map(
        pattern => new Minimatch(pattern.replace(/^\.\//, "")),
    );
    const modules = (await pkg.glob(["dist/esm/**/*.js", "dist/esm/**/*.mjs", "dist/esm/**/*.cjs"])).filter(path => {
        const name = posixPath(relative(dist, path));
        return !excluded.some(pattern => pattern.match(name));
    });
    return { pkg, dist, modules };
}

/**
 * Imports every module of the given targets as the first module of a fresh node process, and prints the modules that
 * fail.
 *
 * A module inside an import cycle can fail when it is the first one loaded, for example with "Cannot access 'X' before
 * initialization", while the package's index loads fine.  This check finds every module that fails this way.  It does
 * not find failures that need two specific modules to be loaded in a given order, nor errors raised after the module
 * finished loading, such as by timers it started.
 *
 * Loading runs the top-level code of each module.  The check does not build; run it after the build.
 *
 * @returns the number of modules that failed to load
 */
export async function checkModuleLoading(targets: LoadCheckTarget[], progress: Progress) {
    const modules = targets.flatMap(({ modules }) => modules);
    const what = `Load ${count(modules.length, "module")} of ${count(targets.length, "package")}`;
    progress.update(what);
    const failures = await loadAll(modules);
    if (failures.length === 0) {
        progress.success(what);
        return 0;
    }
    progress.failure(what);

    for (const { pkg, dist, modules } of targets) {
        const own = new Set(modules);
        const failed = failures
            .filter(({ module }) => own.has(module))
            .sort((a, b) => a.module.localeCompare(b.module));
        if (failed.length) {
            std.out(ansi.red(`Modules of ${pkg.name} that fail when loaded first:`), "\n");
            for (const { module, message } of failed) {
                std.out("  ", ansi.bright.blue(relative(dist, module)), ": ", message, "\n");
            }
        }
    }

    return failures.length;
}

function count(n: number, noun: string) {
    return `${n} ${noun}${n === 1 ? "" : "s"}`;
}

async function loadAll(modules: string[]) {
    const failures = new Array<LoadFailure>();
    let next = 0;

    async function worker() {
        while (next < modules.length) {
            const module = modules[next++];
            const message = await load(module);
            if (message !== undefined) {
                failures.push({ module, message });
            }
        }
    }

    await Promise.all(Array.from({ length: Math.min(availableParallelism(), modules.length) }, worker));
    return failures;
}

/**
 * @returns undefined if the module loads, otherwise the reason it did not
 */
function load(module: string) {
    return new Promise<string | undefined>(resolve => {
        const child = spawn(
            process.execPath,
            ["--enable-source-maps", "--input-type=module", "-e", LOAD_SCRIPT, pathToFileURL(module).href],
            { stdio: ["ignore", "ignore", "pipe"] },
        );

        let stderr = "";
        let exit: { code: number | null; signal: NodeJS.Signals | null } | undefined;
        child.stderr.setEncoding("utf8").on("data", (chunk: string) => (stderr = (stderr + chunk).slice(-STDERR_TAIL)));

        // A subprocess that inherits stderr can keep the pipe open after the child exits, so "close" may never come
        const deadline = setTimeout(() => {
            child.kill("SIGKILL");
            finish(exit === undefined ? `did not finish loading within ${LOAD_TIMEOUT_MS / 1000} s` : undefined);
        }, LOAD_TIMEOUT_MS);
        let afterExit: NodeJS.Timeout | undefined;

        function finish(timeout?: string) {
            clearTimeout(deadline);
            clearTimeout(afterExit);
            child.stderr.destroy();
            if (timeout !== undefined) {
                resolve(timeout);
            } else if (exit?.code === 0) {
                resolve(undefined);
            } else if (exit?.signal) {
                resolve(`killed by ${exit.signal}`);
            } else {
                resolve(reportOf(stderr) ?? `exited with code ${exit?.code}`);
            }
        }

        child.on("error", error => {
            clearTimeout(deadline);
            resolve(error.message);
        });
        child.on("exit", (code, signal) => {
            exit = { code, signal };
            afterExit = setTimeout(finish, STDERR_DRAIN_MS);
        });
        child.on("close", () => finish());
    });
}

function reportOf(stderr: string) {
    const line = stderr
        .split("\n")
        .reverse()
        .find(line => line.startsWith(REPORT_MARKER));
    if (line === undefined) {
        return;
    }
    const { message, location }: { message?: unknown; location?: unknown } = JSON.parse(
        line.slice(REPORT_MARKER.length),
    );
    return typeof location === "string" ? `${message} (at ${location})` : String(message);
}
