# @nacho-iot/js-tools

Build, run, and versioning tooling for TypeScript projects and monorepos, extracted from [matter.js](https://github.com/matter-js/matter.js).

Supports both flat single-package repos and multi-package npm workspaces.

## CLI commands

* `nacho-build` -- build TypeScript packages (type checking, ESM/CJS transpilation); includes subcommands for
  workspace maintenance (`configure`, `relock`, `version`, `cycles`, `load-check`, etc.)
* `nacho-run` -- run a TypeScript script with automatic transpilation and source maps

### `nacho-build load-check`

Imports each module of `dist/esm` as the first module of a fresh node process and exits with code 1 if one fails to
load, for example because of an import cycle.  Run it after the build.  Configure it per package in `package.json`:

```json
"nacho": {
    "loadCheck": { "exclude": ["testing/**"] }
}
```

`exclude` lists glob patterns relative to `dist/esm`.  `"loadCheck": false` skips the package.  Private packages and
packages that are not libraries are skipped unless `loadCheck` is an object, because their modules are often scripts
that do work when loaded.  `--exclude <patterns...>` adds patterns for all packages.  The check also fails when a package with ESM
support has no `dist/esm`, or when no module was found.

## License

Apache-2.0
