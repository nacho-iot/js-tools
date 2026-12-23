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

const LOAD_SCRIPT = `import(process.argv[1]).then(
    () => process.exit(0),
    error => {
        process.stderr.write(String(error?.stack ?? error));
        process.exit(1);
    },
);`;

interface LoadFailure {
    module: string;
    message: string;
}

/**
 * Imports every module of the ESM build of {@link pkg} as the first module of a fresh node process.
 *
 * A module inside an import cycle can fail when it is the first one loaded, for example with "Cannot access 'X' before
 * initialization", while the package's index loads fine.  This check finds every module that fails this way.  It does
 * not find failures that need two specific modules to be loaded in a given order.
 *
 * Loading runs the top-level code of each module.  Runs after the build.  Skips a package without `dist/esm`, a
 * package whose `nacho.loadCheck` is `false`, and a private package unless `nacho.loadCheck` is an object.
 *
 * @param exclude glob patterns, relative to `dist/esm`, of modules that cannot load outside their runtime, such as test
 * helpers that use test runner globals; added to the package's own `nacho.loadCheck.exclude`
 * @returns the number of modules that failed to load
 */
export async function checkModuleLoading(pkg: Package, progress: Progress, exclude: string[]) {
    const settings = pkg.json.nacho?.loadCheck;
    const dist = pkg.resolve("dist/esm");
    if (settings === false || (pkg.json.private && settings === undefined) || !isDirectory(dist)) {
        return 0;
    }

    const excluded = [...exclude, ...(settings?.exclude ?? [])].map(pattern => new Minimatch(pattern));
    const modules = (await pkg.glob("dist/esm/**/*.js")).filter(path => {
        const name = posixPath(relative(dist, path));
        return !excluded.some(pattern => pattern.match(name));
    });

    const what = `${pkg.name} (${modules.length} modules)`;
    progress.update(what);
    const failures = await loadAll(modules);
    if (failures.length === 0) {
        progress.success(what);
    } else {
        progress.failure(what);
        std.out(ansi.red("Modules that fail when loaded first:"), "\n");
        for (const { module, message } of failures.sort((a, b) => a.module.localeCompare(b.module))) {
            std.out("  ", ansi.bright.blue(relative(dist, module)), ": ", message, "\n");
        }
    }

    return failures.length;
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
 * @returns undefined if the module loads, otherwise the error and the first stack frame
 */
function load(module: string) {
    return new Promise<string | undefined>(resolve => {
        const child = spawn(process.execPath, ["-e", LOAD_SCRIPT, pathToFileURL(module).href], {
            stdio: ["ignore", "ignore", "pipe"],
            timeout: LOAD_TIMEOUT_MS,
        });

        let stderr = "";
        child.stderr.setEncoding("utf8").on("data", (chunk: string) => (stderr += chunk));
        child.on("error", error => resolve(error.message));
        child.on("close", (code, signal) => {
            if (code === 0) {
                resolve(undefined);
            } else if (signal !== null) {
                resolve(`did not finish loading within ${LOAD_TIMEOUT_MS / 1000} s`);
            } else {
                resolve(summaryOf(stderr) ?? `exited with code ${code}`);
            }
        });
    });
}

function summaryOf(stderr: string) {
    const lines = stderr
        .split("\n")
        .map(line => line.trim())
        .filter(line => line !== "");
    const message = lines.find(line => !line.startsWith("at ") && !line.startsWith("(node:"));
    const frame = lines.find(line => line.startsWith("at "));
    if (message === undefined) {
        return;
    }
    return frame === undefined ? message : `${message} (${frame})`;
}
