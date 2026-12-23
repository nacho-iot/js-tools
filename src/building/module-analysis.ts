/**
 * @license
 * Copyright 2022-2026 Greg Lauckhart <greg@lauckhart.com>
 * SPDX-License-Identifier: Apache-2.0
 */

import {
    ClassDeclaration,
    ClassExpression,
    ExportDeclaration,
    Expression,
    HeritageClauseElement,
    Identifier,
    ImportDeclaration,
    isArrowFunction,
    isBindingElement,
    isArrayBindingPattern,
    isObjectBindingPattern,
    isVariableStatement,
    isNamespaceExport,
    isExportAssignment,
    isBreakOrContinueStatement,
    isCallExpression,
    isClassDeclaration,
    isClassExpression,
    isClassStaticBlockDeclaration,
    isComputedPropertyName,
    isConstructorDeclaration,
    isDecorator,
    isEnumDeclaration,
    isEnumMember,
    isExportDeclaration,
    isExpressionWithTypeArguments,
    isExternalModuleReference,
    isFunctionDeclaration,
    isFunctionExpression,
    isGetAccessorDeclaration,
    isIdentifier,
    isImportDeclaration,
    isImportEqualsDeclaration,
    isInterfaceDeclaration,
    isLabeledStatement,
    isMetaProperty,
    isMethodDeclaration,
    isModuleDeclaration,
    isNamedExports,
    isNamedImports,
    isNamespaceImport,
    isNewExpression,
    isParameterDeclaration,
    isParenthesizedExpression,
    isPropertyAccessExpression,
    isPropertyAssignment,
    isPropertyDeclaration,
    isSetAccessorDeclaration,
    isShorthandPropertyAssignment,
    isStringLiteral,
    isTypeAliasDeclaration,
    isTypeNode,
    isVariableDeclaration,
    ModifierFlags,
    Node,
    SourceFile,
    SyntaxKind,
} from "typescript/ast";

/** An import that loads another module when this module loads. */
export interface ModuleImport {
    specifier: string;

    /** The value bindings the import creates. */
    bindings: ImportBinding[];
}

export interface ImportBinding {
    local: string;

    /** Exported name in the imported module: `default`, a name, or `*` for a namespace import. */
    imported: string;
}

/** What a module exports, so that a binding can be traced through re-exports to the module that defines it. */
export interface ModuleExports {
    /** Names this module defines and exports itself. */
    declared: Set<string>;

    /** Exported function declarations.  They exist before the module runs, so reading one is safe at any time. */
    functions: Set<string>;

    /** Names this module exports from another module. */
    forwarded: { exported: string; specifier: string; imported: string }[];

    /** Specifiers of `export * from` declarations. */
    stars: string[];
}

/** A read of an imported binding while the module itself loads. */
export interface LoadTimeUse {
    name: string;
    kind: "extends" | "calls" | "constructs" | "reads";

    /** One-based line of the use. */
    line: number;
}

export interface ModuleAnalysis {
    imports: ModuleImport[];
    exports: ModuleExports;
    loadTimeUses: LoadTimeUse[];
}

/**
 * Finds the imports of a module and the imported bindings it reads while it loads.
 *
 * Type-only, deferred, dynamic and fully-elided imports are not load-time imports.  A load-time use is a reference
 * outside any function body: top-level statements, `extends` clauses, decorators, computed names, static members,
 * enum initializers and namespace bodies.  The bodies of local functions called and local classes constructed at load
 * time count as well, so do the bodies of immediately invoked functions.  The analysis is syntactic, so it does not
 * follow calls into other modules.
 */
export function analyzeModule(source: SourceFile): ModuleAnalysis {
    const imports = importsOf(source);
    const imported = new Set(imports.flatMap(({ bindings }) => bindings.map(({ local }) => local)));
    const lineStarts = lineStartsOf(source.text);
    const loadTimeUses = Array<LoadTimeUse>();

    const localFunctions = new Map<string, Node>();
    const localClasses = new Map<string, ClassDeclaration | ClassExpression>();
    collectLocals(source);
    const enteredLocals = new Set<string>();

    for (const statement of source.statements) {
        evaluate(statement);
    }

    return { imports, exports: exportsOf(source, imports), loadTimeUses };

    function collectLocals(source: SourceFile) {
        for (const statement of source.statements) {
            if (isFunctionDeclaration(statement) && statement.name !== undefined && statement.body !== undefined) {
                localFunctions.set(statement.name.text, statement.body);
            } else if (isClassDeclaration(statement) && statement.name !== undefined) {
                localClasses.set(statement.name.text, statement);
            } else {
                statement.forEachChild(function collect(node: Node): undefined {
                    if (isVariableDeclaration(node) && isIdentifier(node.name) && node.initializer !== undefined) {
                        const value = unwrapped(node.initializer);
                        if (isArrowFunction(value) || isFunctionExpression(value)) {
                            localFunctions.set(node.name.text, value.body);
                        } else if (isClassExpression(value)) {
                            localClasses.set(node.name.text, value);
                        }
                    } else if (!isTypeNode(node)) {
                        node.forEachChild(collect);
                    }
                });
            }
        }
    }

    function use(identifier: Identifier, kind: LoadTimeUse["kind"]) {
        const name = identifier.text;
        if (imported.has(name)) {
            loadTimeUses.push({ name, kind, line: lineOf(lineStarts, identifier.end - name.length) });
        }
    }

    function evaluate(node: Node): undefined {
        if (
            isTypeNode(node) ||
            isInterfaceDeclaration(node) ||
            isTypeAliasDeclaration(node) ||
            isImportDeclaration(node) ||
            isExportDeclaration(node) ||
            isImportEqualsDeclaration(node) ||
            isFunctionDeclaration(node) ||
            isFunctionExpression(node) ||
            isArrowFunction(node) ||
            isBreakOrContinueStatement(node) ||
            isMetaProperty(node) ||
            hasModifier(node, ModifierFlags.Ambient)
        ) {
            return;
        }

        if (isClassDeclaration(node) || isClassExpression(node)) {
            defineClass(node);
        } else if (isCallExpression(node)) {
            const callee = unwrapped(node.expression);
            if (isArrowFunction(callee) || isFunctionExpression(callee)) {
                evaluate(callee.body);
            } else if (isIdentifier(callee)) {
                use(callee, "calls");
                enterLocal(callee.text, () => localFunctions.get(callee.text), evaluate);
            } else {
                evaluate(node.expression);
            }
            node.arguments.forEach(evaluate);
        } else if (isNewExpression(node)) {
            const callee = unwrapped(node.expression);
            if (isIdentifier(callee)) {
                use(callee, "constructs");
                construct(callee.text);
            } else {
                evaluate(node.expression);
            }
            node.arguments?.forEach(evaluate);
        } else if (isPropertyAccessExpression(node)) {
            evaluate(node.expression);
        } else if (isPropertyAssignment(node)) {
            evaluateName(node.name);
            evaluate(node.initializer);
        } else if (isShorthandPropertyAssignment(node)) {
            if (isIdentifier(node.name)) {
                use(node.name, "reads");
            }
        } else if (isMethodDeclaration(node) || isGetAccessorDeclaration(node) || isSetAccessorDeclaration(node)) {
            evaluateName(node.name);
        } else if (isVariableDeclaration(node)) {
            if (node.initializer !== undefined) {
                evaluate(node.initializer);
            }
        } else if (isLabeledStatement(node)) {
            evaluate(node.statement);
        } else if (isEnumDeclaration(node)) {
            node.members.forEach(evaluate);
        } else if (isEnumMember(node)) {
            if (node.initializer !== undefined) {
                evaluate(node.initializer);
            }
        } else if (isModuleDeclaration(node)) {
            if (node.body !== undefined) {
                evaluate(node.body);
            }
        } else if (isIdentifier(node)) {
            use(node, "reads");
        } else {
            node.forEachChild(evaluate);
        }
    }

    function evaluateName(name: Node) {
        if (isComputedPropertyName(name)) {
            evaluate(name.expression);
        }
    }

    /** Evaluates what runs when the class definition itself runs, not what runs per instance. */
    function defineClass(node: ClassDeclaration | ClassExpression) {
        node.modifiers?.forEach(modifier => isDecorator(modifier) && evaluate(modifier.expression));

        for (const clause of node.heritageClauses ?? []) {
            if (clause.token !== SyntaxKind.ExtendsKeyword) {
                continue;
            }
            for (const expression of heritageExpressions(clause.types)) {
                if (isIdentifier(expression)) {
                    use(expression, "extends");
                } else {
                    evaluate(expression);
                }
            }
        }

        for (const member of node.members) {
            if (
                isPropertyDeclaration(member) ||
                isMethodDeclaration(member) ||
                isGetAccessorDeclaration(member) ||
                isSetAccessorDeclaration(member)
            ) {
                member.modifiers?.forEach(modifier => isDecorator(modifier) && evaluate(modifier.expression));
                evaluateName(member.name);
            }
            if (isClassStaticBlockDeclaration(member)) {
                evaluate(member.body);
            } else if (
                isPropertyDeclaration(member) &&
                hasModifier(member, ModifierFlags.Static) &&
                member.initializer !== undefined
            ) {
                evaluate(member.initializer);
            }
        }
    }

    /** Evaluates what runs when a local class is instantiated at load time. */
    function construct(name: string) {
        enterLocal(
            `new ${name}`,
            () => localClasses.get(name),
            definition => {
                for (const clause of definition.heritageClauses ?? []) {
                    for (const expression of heritageExpressions(clause.types)) {
                        if (clause.token === SyntaxKind.ExtendsKeyword && isIdentifier(expression)) {
                            construct(expression.text);
                        }
                    }
                }
                for (const member of definition.members) {
                    if (isConstructorDeclaration(member) && member.body !== undefined) {
                        evaluate(member.body);
                    } else if (
                        isPropertyDeclaration(member) &&
                        !hasModifier(member, ModifierFlags.Static) &&
                        member.initializer !== undefined
                    ) {
                        evaluate(member.initializer);
                    }
                }
            },
        );
    }

    /** Evaluates a local definition once, which also ends recursion between local functions. */
    function enterLocal<T>(key: string, lookup: () => T | undefined, enter: (definition: T) => void) {
        const definition = lookup();
        if (definition === undefined || enteredLocals.has(key)) {
            return;
        }
        enteredLocals.add(key);
        enter(definition);
    }
}

/**
 * Load-time imports of a module.  An import with bindings counts only if one of them is used as a value, because
 * esbuild removes an import whose bindings are used only as types (`isolatedModules` without `verbatimModuleSyntax`).
 */
function importsOf(source: SourceFile) {
    const valueReferences = valueReferencesOf(source);
    return allImportsOf(source)
        .map(({ specifier, bindings, bare }) => ({
            specifier,
            bindings: bindings.filter(({ local }) => valueReferences.has(local)),
            bare,
        }))
        .filter(({ bindings, bare }) => bare || bindings.length)
        .map(({ specifier, bindings }) => ({ specifier, bindings }));
}

/** Names of identifiers in value positions anywhere in the module, function bodies included. */
function valueReferencesOf(source: SourceFile) {
    const references = new Set<string>();

    function visit(node: Node): undefined {
        if (
            isTypeNode(node) ||
            isInterfaceDeclaration(node) ||
            isTypeAliasDeclaration(node) ||
            isImportDeclaration(node) ||
            isImportEqualsDeclaration(node) ||
            hasModifier(node, ModifierFlags.Ambient)
        ) {
            return;
        }
        if (isExportDeclaration(node)) {
            const clause = node.exportClause;
            if (
                node.moduleSpecifier === undefined &&
                !node.isTypeOnly &&
                clause !== undefined &&
                isNamedExports(clause)
            ) {
                for (const element of clause.elements) {
                    if (!element.isTypeOnly) {
                        references.add((element.propertyName ?? element.name).text);
                    }
                }
            }
            return;
        }
        if (isPropertyAccessExpression(node)) {
            visit(node.expression);
            return;
        }
        if (isPropertyAssignment(node)) {
            if (isComputedPropertyName(node.name)) {
                visit(node.name);
            }
            visit(node.initializer);
            return;
        }
        if (isIdentifier(node)) {
            references.add(node.text);
            return;
        }
        if (isBreakOrContinueStatement(node)) {
            return;
        }
        const names = declaredNamesOf(node);
        node.forEachChild(child => (names.includes(child) ? undefined : visit(child)));
    }

    source.forEachChild(visit);
    return references;
}

/** Identifiers of a node that name what it declares, so they are not references to an import of the same name. */
function declaredNamesOf(node: Node): Node[] {
    if (
        isFunctionDeclaration(node) ||
        isFunctionExpression(node) ||
        isClassDeclaration(node) ||
        isClassExpression(node) ||
        isMethodDeclaration(node) ||
        isPropertyDeclaration(node) ||
        isGetAccessorDeclaration(node) ||
        isSetAccessorDeclaration(node) ||
        isEnumMember(node) ||
        isParameterDeclaration(node) ||
        isVariableDeclaration(node)
    ) {
        return node.name !== undefined && isIdentifier(node.name) ? [node.name] : [];
    }
    if (isBindingElement(node)) {
        return [node.name, node.propertyName].filter(name => name !== undefined && isIdentifier(name));
    }
    if (isLabeledStatement(node)) {
        return [node.label];
    }
    return [];
}

function allImportsOf(source: SourceFile) {
    const imports = Array<ModuleImport & { bare: boolean }>();

    function add(specifier: Node | undefined, bindings: ImportBinding[], bare = false) {
        if (specifier !== undefined && isStringLiteral(specifier)) {
            imports.push({ specifier: specifier.text, bindings, bare });
        }
    }

    function visit(node: Node): undefined {
        if (isImportDeclaration(node)) {
            if (importsAtLoadTime(node)) {
                add(node.moduleSpecifier, bindingsOf(node), node.importClause === undefined);
            }
        } else if (isExportDeclaration(node)) {
            if (exportsAtLoadTime(node)) {
                add(node.moduleSpecifier, [], true);
            }
        } else if (
            isImportEqualsDeclaration(node) &&
            !node.isTypeOnly &&
            isExternalModuleReference(node.moduleReference)
        ) {
            add(node.moduleReference.expression, [{ local: node.name.text, imported: "*" }]);
        }

        node.forEachChild(visit);
    }

    source.forEachChild(visit);

    return imports;
}

function bindingsOf(node: ImportDeclaration) {
    const clause = node.importClause;
    const bindings = Array<ImportBinding>();
    if (clause === undefined) {
        return bindings;
    }
    if (clause.name !== undefined) {
        bindings.push({ local: clause.name.text, imported: "default" });
    }
    const named = clause.namedBindings;
    if (named !== undefined && isNamespaceImport(named)) {
        bindings.push({ local: named.name.text, imported: "*" });
    } else if (named !== undefined && isNamedImports(named)) {
        for (const element of named.elements) {
            if (!element.isTypeOnly) {
                bindings.push({ local: element.name.text, imported: (element.propertyName ?? element.name).text });
            }
        }
    }
    return bindings;
}

function exportsOf(source: SourceFile, imports: ModuleImport[]): ModuleExports {
    const exports: ModuleExports = { declared: new Set(), functions: new Set(), forwarded: [], stars: [] };
    const importBindings = new Map(
        imports.flatMap(({ specifier, bindings }) => bindings.map(binding => [binding.local, { specifier, binding }])),
    );
    const localFunctions = new Set<string>();
    for (const statement of source.statements) {
        if (isFunctionDeclaration(statement) && statement.name !== undefined) {
            localFunctions.add(statement.name.text);
        }
    }

    for (const statement of source.statements) {
        if (isExportDeclaration(statement)) {
            if (statement.isTypeOnly) {
                continue;
            }
            const specifier = statement.moduleSpecifier;
            const clause = statement.exportClause;
            if (specifier !== undefined && isStringLiteral(specifier)) {
                if (clause === undefined) {
                    exports.stars.push(specifier.text);
                } else if (isNamespaceExport(clause)) {
                    exports.forwarded.push({ exported: clause.name.text, specifier: specifier.text, imported: "*" });
                } else {
                    for (const element of clause.elements) {
                        if (!element.isTypeOnly) {
                            const imported = (element.propertyName ?? element.name).text;
                            exports.forwarded.push({
                                exported: element.name.text,
                                specifier: specifier.text,
                                imported,
                            });
                        }
                    }
                }
            } else if (clause !== undefined && isNamedExports(clause)) {
                for (const element of clause.elements) {
                    if (element.isTypeOnly) {
                        continue;
                    }
                    const local = (element.propertyName ?? element.name).text;
                    const viaImport = importBindings.get(local);
                    if (viaImport !== undefined) {
                        exports.forwarded.push({
                            exported: element.name.text,
                            specifier: viaImport.specifier,
                            imported: viaImport.binding.imported,
                        });
                    } else {
                        exports.declared.add(element.name.text);
                        if (localFunctions.has(local)) {
                            exports.functions.add(element.name.text);
                        }
                    }
                }
            }
        } else if (isExportAssignment(statement)) {
            if (!statement.isExportEquals) {
                exports.declared.add("default");
            }
        } else if (hasModifier(statement, ModifierFlags.Export) && !hasModifier(statement, ModifierFlags.Ambient)) {
            const names = hasModifier(statement, ModifierFlags.Default) ? ["default"] : declaredNames(statement);
            for (const exported of names) {
                exports.declared.add(exported);
                if (isFunctionDeclaration(statement)) {
                    exports.functions.add(exported);
                }
            }
        }
    }

    return exports;
}

function declaredNames(statement: Node) {
    if (
        isFunctionDeclaration(statement) ||
        isClassDeclaration(statement) ||
        isEnumDeclaration(statement) ||
        isModuleDeclaration(statement)
    ) {
        return statement.name !== undefined && isIdentifier(statement.name) ? [statement.name.text] : [];
    }
    if (isVariableStatement(statement)) {
        const names = Array<string>();
        for (const declaration of statement.declarationList.declarations) {
            collectBindingNames(declaration.name, names);
        }
        return names;
    }
    return [];
}

function collectBindingNames(name: Node, names: string[]) {
    if (isIdentifier(name)) {
        names.push(name.text);
    } else if (isObjectBindingPattern(name) || isArrayBindingPattern(name)) {
        for (const element of name.elements) {
            if (isBindingElement(element) && element.name !== undefined) {
                collectBindingNames(element.name, names);
            }
        }
    }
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

function heritageExpressions(types: readonly HeritageClauseElement[]) {
    return types.filter(isExpressionWithTypeArguments).map(({ expression }) => expression);
}

function unwrapped(expression: Expression): Expression {
    return isParenthesizedExpression(expression) ? unwrapped(expression.expression) : expression;
}

function hasModifier(node: Node, flag: ModifierFlags) {
    return "modifierFlags" in node && typeof node.modifierFlags === "number" && (node.modifierFlags & flag) !== 0;
}

function lineStartsOf(text: string) {
    const starts = [0];
    for (let index = text.indexOf("\n"); index !== -1; index = text.indexOf("\n", index + 1)) {
        starts.push(index + 1);
    }
    return starts;
}

function lineOf(lineStarts: number[], position: number) {
    let low = 0;
    let high = lineStarts.length - 1;
    while (low < high) {
        const middle = (low + high + 1) >> 1;
        if (lineStarts[middle] <= position) {
            low = middle;
        } else {
            high = middle - 1;
        }
    }
    return low + 1;
}
