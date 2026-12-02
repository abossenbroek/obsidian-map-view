/**
 * @module check-docs
 *
 * Zero-dependency TypeScript AST JSDoc/ESDoc linter for `src/*.ts`.
 * Enforces `@module` file headers, JSDoc coverage on exported declarations and
 * public class members, exact `@param` names/order, `@returns` accuracy, no
 * redundant `{Type}` annotations in `@param`/`@returns`, and consistent `@throws`.
 */

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';

const MODULE_TAG_RE = /@module\s+\S+/;
const REDUNDANT_TYPE_RE = /@(?:param|returns?)\s+\{[^}]+\}/;
const BARE_THROWS_ERROR_RE = /@throws\s+Error\b/;
const EMPTY_LINK_RE = /\{@link\s*\}/;

/**
 * Recursively collect all `.ts` files under `dir`, excluding `.d.ts` only if requested.
 * @param dir Directory path to walk.
 * @returns Sorted list of TypeScript file paths.
 */
export function collectTsFiles(dir) {
    const results = [];
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
        const full = path.join(dir, entry.name);
        if (entry.isDirectory()) {
            results.push(...collectTsFiles(full));
        } else if (entry.isFile() && entry.name.endsWith('.ts')) {
            results.push(full);
        }
    }
    results.sort();
    return results;
}

/**
 * Extract the last `/** ... * /` leading JSDoc comment immediately preceding `node`.
 * @param node AST node to inspect.
 * @param sourceFile Containing TypeScript source file.
 * @returns Raw comment text and starting line (1-based), or `null` if none.
 */
function getLeadingJsDoc(node, sourceFile) {
    const fullText = sourceFile.getFullText();
    const ranges = ts.getLeadingCommentRanges(fullText, node.getFullStart());
    if (!ranges || ranges.length === 0) return null;

    // Walk backward to find the closest JSDoc block attached to this declaration
    for (let i = ranges.length - 1; i >= 0; i--) {
        const range = ranges[i];
        if (range.kind !== ts.SyntaxKind.MultiLineCommentTrivia) continue;
        const text = fullText.slice(range.pos, range.end);
        if (!text.startsWith('/**') || text.startsWith('/***')) continue;
        const { line } = sourceFile.getLineAndCharacterOfPosition(range.pos);
        return { text, line: line + 1, pos: range.pos, end: range.end };
    }
    return null;
}

/**
 * Parse JSDoc summary text and tag entries from a raw `/** ... * /` comment block.
 * @param rawComment Raw JSDoc comment text including delimiters.
 * @returns Parsed summary and structured tags.
 */
function parseJsDocComment(rawComment) {
    const inner = rawComment
        .replace(/^\/\*\*/, '')
        .replace(/\*\/$/, '')
        .split('\n')
        .map((line) => line.replace(/^\s*\*\s?/, ''));

    const summaryLines = [];
    const tags = [];
    let currentTag = null;

    for (const line of inner) {
        const tagMatch = line.match(/^@([a-zA-Z]+)(?:\s+(.*))?$/);
        if (tagMatch) {
            if (currentTag) tags.push(currentTag);
            currentTag = {
                name: tagMatch[1],
                raw: line,
                rest: (tagMatch[2] ?? '').trim(),
            };
        } else if (currentTag) {
            const trimmed = line.trim();
            if (trimmed.length > 0) {
                currentTag.rest = currentTag.rest
                    ? `${currentTag.rest} ${trimmed}`
                    : trimmed;
            }
        } else {
            summaryLines.push(line);
        }
    }
    if (currentTag) tags.push(currentTag);

    return {
        summary: summaryLines.join('\n').trim(),
        tags,
    };
}

/**
 * Check whether a function-like AST node contains a `return <expr>` statement
 * in its own direct body (without recursing into nested functions or classes).
 * @param body Function body AST node.
 * @returns `true` if a value-returning `return` statement exists.
 */
function bodyHasValueReturn(body) {
    if (!body) return false;
    if (!ts.isBlock(body)) return true; // concise arrow expression body always returns a value

    let found = false;
    function visit(node) {
        if (found) return;
        if (ts.isReturnStatement(node)) {
            if (node.expression) found = true;
            return;
        }
        if (
            ts.isFunctionDeclaration(node) ||
            ts.isFunctionExpression(node) ||
            ts.isArrowFunction(node) ||
            ts.isMethodDeclaration(node) ||
            ts.isClassLike(node) ||
            ts.isGetAccessorDeclaration(node) ||
            ts.isSetAccessorDeclaration(node)
        ) {
            return;
        }
        ts.forEachChild(node, visit);
    }
    ts.forEachChild(body, visit);
    return found;
}

/**
 * Classify a function-like node's return expectation for `@returns` linting.
 * @param node Function, method, getter, or arrow function node.
 * @returns `'void'` for explicit sync void, `'value'` when a return value is expected, or `'unknown'`.
 */
function classifyReturnExpectation(node) {
    if (
        ts.isConstructorDeclaration(node) ||
        ts.isSetAccessorDeclaration(node)
    ) {
        return 'none';
    }
    if (ts.isGetAccessorDeclaration(node)) {
        return 'value';
    }

    const isAsync = Boolean(
        ts.canHaveModifiers(node) &&
        ts
            .getModifiers(node)
            ?.some((m) => m.kind === ts.SyntaxKind.AsyncKeyword),
    );

    if (node.type) {
        if (node.type.kind === ts.SyntaxKind.VoidKeyword) {
            return isAsync ? 'unknown' : 'void';
        }
        if (
            ts.isTypeReferenceNode(node.type) &&
            ts.isIdentifier(node.type.typeName) &&
            node.type.typeName.text === 'Promise' &&
            node.type.typeArguments?.length === 1 &&
            node.type.typeArguments[0].kind === ts.SyntaxKind.VoidKeyword
        ) {
            return 'promise-void';
        }
        return 'value';
    }

    if (bodyHasValueReturn(node.body)) {
        return 'value';
    }
    return isAsync ? 'promise-void' : 'void';
}

/**
 * Check whether an AST node has an `export` modifier.
 * @param node AST node to inspect.
 * @returns `true` if exported.
 */
function isExported(node) {
    return Boolean(
        ts.canHaveModifiers(node) &&
        ts
            .getModifiers(node)
            ?.some((m) => m.kind === ts.SyntaxKind.ExportKeyword),
    );
}

/**
 * Check whether a class member is `private` or `protected`.
 * @param member Class element node.
 * @returns `true` if non-public.
 */
function isNonPublicMember(member) {
    if (!ts.canHaveModifiers(member)) return false;
    const mods = ts.getModifiers(member);
    if (!mods) return false;
    return mods.some(
        (m) =>
            m.kind === ts.SyntaxKind.PrivateKeyword ||
            m.kind === ts.SyntaxKind.ProtectedKeyword,
    );
}

/**
 * Validate raw JSDoc tag syntax (redundant `{Type}`, bare `@throws Error`, empty `{@link}`).
 * @param rawComment Raw JSDoc block text.
 * @param filePath File path for diagnostics.
 * @param startLine 1-based starting line of the comment.
 * @param issues Mutable list to append diagnostics to.
 */
function checkCommentTagHygiene(rawComment, filePath, startLine, issues) {
    const lines = rawComment.split('\n');
    for (let i = 0; i < lines.length; i++) {
        const line = lines[i];
        const lineNum = startLine + i;
        if (REDUNDANT_TYPE_RE.test(line)) {
            issues.push({
                file: filePath,
                line: lineNum,
                rule: 'redundant-jsdoc-type',
                message:
                    'Do not duplicate TypeScript types in @param/@returns `{Type}` braces.',
            });
        }
        if (BARE_THROWS_ERROR_RE.test(line)) {
            issues.push({
                file: filePath,
                line: lineNum,
                rule: 'bare-throws',
                message:
                    'Use `@throws When/If ...` or `@throws {Error} ...` instead of bare `@throws Error`.',
            });
        }
        if (EMPTY_LINK_RE.test(line)) {
            issues.push({
                file: filePath,
                line: lineNum,
                rule: 'empty-link',
                message: 'Empty `{@link}` tag.',
            });
        }
    }
}

/**
 * Validate `@param` and `@returns` tags on a documented function-like AST node.
 * @param fnNode Function, method, constructor, getter, setter, or arrow function.
 * @param symbolName Human-readable symbol name for error messages.
 * @param jsdoc Parsed JSDoc object (`{ text, line }`).
 * @param filePath File path for diagnostics.
 * @param requireReturns Whether non-void returns require an explicit `@returns` tag.
 * @param issues Mutable list to append diagnostics to.
 */
function checkFunctionJsDoc(
    fnNode,
    symbolName,
    jsdoc,
    filePath,
    requireReturns,
    issues,
) {
    const parsed = parseJsDocComment(jsdoc.text);

    if (!parsed.summary && parsed.tags.length === 0) {
        issues.push({
            file: filePath,
            line: jsdoc.line,
            rule: 'empty-jsdoc',
            message: `JSDoc on '${symbolName}' has no description.`,
        });
    }

    // Collect signature parameters (skip TypeScript's synthetic `this` parameter)
    const sigParams = (fnNode.parameters ?? [])
        .filter((p) => !(ts.isIdentifier(p.name) && p.name.text === 'this'))
        .map((p, idx) => ({
            index: idx,
            name: ts.isIdentifier(p.name) ? p.name.text : null,
        }));

    const sigNameToIndex = new Map();
    for (const p of sigParams) {
        if (p.name !== null) {
            sigNameToIndex.set(p.name, p.index);
        }
    }
    const hasDestructuredParam = sigParams.some((p) => p.name === null);

    // Collect top-level @param tags (ignore nested property docs like `@param opts.foo`)
    const docParams = [];
    const seenDocParams = new Set();
    for (const tag of parsed.tags) {
        if (tag.name !== 'param') continue;
        const m = tag.rest.match(
            /^(\[)?([A-Za-z0-9_$.]+)(?:=[^\]]*)?\]?(?:\s+-\s+|\s+)?(.*)$/,
        );
        if (!m) {
            issues.push({
                file: filePath,
                line: jsdoc.line,
                rule: 'invalid-param-tag',
                message: `Malformed @param tag on '${symbolName}': ${tag.raw}`,
            });
            continue;
        }
        const rawName = m[2];
        const desc = (m[3] ?? '').trim();
        if (rawName.includes('.')) {
            // Sub-property documentation (e.g. `@param options.timeout`)
            const rootName = rawName.split('.')[0];
            if (!hasDestructuredParam && !sigNameToIndex.has(rootName)) {
                issues.push({
                    file: filePath,
                    line: jsdoc.line,
                    rule: 'unknown-param',
                    message: `@param '${rawName}' on '${symbolName}' does not match any parameter.`,
                });
            }
            continue;
        }

        if (seenDocParams.has(rawName)) {
            issues.push({
                file: filePath,
                line: jsdoc.line,
                rule: 'duplicate-param',
                message: `Duplicate @param '${rawName}' on '${symbolName}'.`,
            });
        }
        seenDocParams.add(rawName);
        docParams.push({ name: rawName, desc });

        if (!desc) {
            issues.push({
                file: filePath,
                line: jsdoc.line,
                rule: 'empty-param-desc',
                message: `@param '${rawName}' on '${symbolName}' is missing a description.`,
            });
        }

        if (!hasDestructuredParam && !sigNameToIndex.has(rawName)) {
            issues.push({
                file: filePath,
                line: jsdoc.line,
                rule: 'unknown-param',
                message: `@param '${rawName}' on '${symbolName}' does not match any parameter in signature.`,
            });
        }
    }

    // Check missing params and parameter order
    if (!hasDestructuredParam) {
        for (const p of sigParams) {
            if (p.name !== null && !seenDocParams.has(p.name)) {
                issues.push({
                    file: filePath,
                    line: jsdoc.line,
                    rule: 'missing-param',
                    message: `Missing @param '${p.name}' on '${symbolName}'.`,
                });
            }
        }
        let prevIndex = -1;
        for (const dp of docParams) {
            const idx = sigNameToIndex.get(dp.name);
            if (idx !== undefined) {
                if (idx < prevIndex) {
                    issues.push({
                        file: filePath,
                        line: jsdoc.line,
                        rule: 'param-order',
                        message: `@param '${dp.name}' on '${symbolName}' is out of signature order.`,
                    });
                }
                prevIndex = idx;
            }
        }
    } else if (docParams.length < sigParams.length) {
        issues.push({
            file: filePath,
            line: jsdoc.line,
            rule: 'missing-param',
            message: `'${symbolName}' documents ${docParams.length} parameter(s), expected ${sigParams.length}.`,
        });
    }

    // Check @returns / @return
    const returnTags = parsed.tags.filter(
        (t) => t.name === 'returns' || t.name === 'return',
    );
    const returnKind = classifyReturnExpectation(fnNode);

    for (const rt of returnTags) {
        if (!rt.rest) {
            issues.push({
                file: filePath,
                line: jsdoc.line,
                rule: 'empty-returns-desc',
                message: `@${rt.name} on '${symbolName}' is missing a description.`,
            });
        }
    }

    if (returnKind === 'void' && returnTags.length > 0) {
        issues.push({
            file: filePath,
            line: jsdoc.line,
            rule: 'sync-void-returns',
            message: `Synchronous void function '${symbolName}' should not have @returns.`,
        });
    } else if (
        requireReturns &&
        returnKind === 'value' &&
        returnTags.length === 0
    ) {
        issues.push({
            file: filePath,
            line: jsdoc.line,
            rule: 'missing-returns',
            message: `Missing @returns on non-void '${symbolName}'.`,
        });
    }
}

/**
 * Lint a single TypeScript source string for ESDoc/JSDoc completeness and accuracy.
 * @param filePath Display/relative path for diagnostics.
 * @param sourceText Full TypeScript source contents.
 * @returns Array of lint issues (empty when clean).
 */
export function checkSourceText(filePath, sourceText) {
    const issues = [];
    const sourceFile = ts.createSourceFile(
        filePath,
        sourceText,
        ts.ScriptTarget.Latest,
        true,
        ts.ScriptKind.TS,
    );

    // 1. Check top-of-file `@module` header
    const leadingFileComments = ts.getLeadingCommentRanges(sourceText, 0) ?? [];
    const firstJsDocRange = leadingFileComments.find((r) => {
        if (r.kind !== ts.SyntaxKind.MultiLineCommentTrivia) return false;
        const txt = sourceText.slice(r.pos, r.end);
        return txt.startsWith('/**') && !txt.startsWith('/***');
    });
    if (!firstJsDocRange) {
        issues.push({
            file: filePath,
            line: 1,
            rule: 'missing-module',
            message:
                'File is missing a top-level `/** @module <name> */` header.',
        });
    } else {
        const headerText = sourceText.slice(
            firstJsDocRange.pos,
            firstJsDocRange.end,
        );
        if (!MODULE_TAG_RE.test(headerText)) {
            issues.push({
                file: filePath,
                line: 1,
                rule: 'missing-module',
                message:
                    'Top-level file JSDoc header must include `@module <name>`.',
            });
        }
    }

    // 2. Scan all JSDoc comment blocks in the file for tag syntax hygiene
    const visitedCommentStarts = new Set();
    function scanAllComments(node) {
        const ranges = ts.getLeadingCommentRanges(
            sourceText,
            node.getFullStart(),
        );
        if (ranges) {
            for (const r of ranges) {
                if (
                    r.kind !== ts.SyntaxKind.MultiLineCommentTrivia ||
                    visitedCommentStarts.has(r.pos)
                ) {
                    continue;
                }
                const text = sourceText.slice(r.pos, r.end);
                if (!text.startsWith('/**') || text.startsWith('/***')) {
                    continue;
                }
                visitedCommentStarts.add(r.pos);
                const { line } = sourceFile.getLineAndCharacterOfPosition(
                    r.pos,
                );
                checkCommentTagHygiene(text, filePath, line + 1, issues);
            }
        }
        ts.forEachChild(node, scanAllComments);
    }
    scanAllComments(sourceFile);

    // 3. Check top-level declarations and exported class members
    for (const stmt of sourceFile.statements) {
        const exported = isExported(stmt);
        const { line: stmtLine0 } = sourceFile.getLineAndCharacterOfPosition(
            stmt.getStart(sourceFile),
        );
        const stmtLine = stmtLine0 + 1;

        if (ts.isFunctionDeclaration(stmt)) {
            // Skip overload implementation if an overload signature precedes it without own doc,
            // or check every declaration with a body or exported signature.
            const name = stmt.name?.text ?? '<anonymous>';
            const jsdoc = getLeadingJsDoc(stmt, sourceFile);
            if (exported && !jsdoc) {
                issues.push({
                    file: filePath,
                    line: stmtLine,
                    rule: 'missing-export-jsdoc',
                    message: `Exported function '${name}' is missing JSDoc.`,
                });
            } else if (jsdoc) {
                checkFunctionJsDoc(
                    stmt,
                    name,
                    jsdoc,
                    filePath,
                    exported,
                    issues,
                );
            }
            continue;
        }

        if (ts.isClassDeclaration(stmt)) {
            const className = stmt.name?.text ?? '<anonymous class>';
            const classJsDoc = getLeadingJsDoc(stmt, sourceFile);
            if (exported && !classJsDoc) {
                issues.push({
                    file: filePath,
                    line: stmtLine,
                    rule: 'missing-export-jsdoc',
                    message: `Exported class '${className}' is missing JSDoc.`,
                });
            }

            for (const member of stmt.members) {
                const isFnMember =
                    ts.isMethodDeclaration(member) ||
                    ts.isConstructorDeclaration(member) ||
                    ts.isGetAccessorDeclaration(member) ||
                    ts.isSetAccessorDeclaration(member);
                if (!isFnMember) continue;

                const nonPublic = isNonPublicMember(member);
                const memberName = ts.isConstructorDeclaration(member)
                    ? `${className}.constructor`
                    : `${className}.${member.name?.getText(sourceFile) ?? '<member>'}`;
                const memberJsDoc = getLeadingJsDoc(member, sourceFile);
                const { line: mLine0 } =
                    sourceFile.getLineAndCharacterOfPosition(
                        member.getStart(sourceFile),
                    );

                if (exported && !nonPublic && !memberJsDoc) {
                    issues.push({
                        file: filePath,
                        line: mLine0 + 1,
                        rule: 'missing-method-jsdoc',
                        message: `Public member '${memberName}' is missing JSDoc.`,
                    });
                } else if (memberJsDoc) {
                    checkFunctionJsDoc(
                        member,
                        memberName,
                        memberJsDoc,
                        filePath,
                        exported && !nonPublic,
                        issues,
                    );
                }
            }
            continue;
        }

        if (
            ts.isInterfaceDeclaration(stmt) ||
            ts.isTypeAliasDeclaration(stmt) ||
            ts.isEnumDeclaration(stmt)
        ) {
            if (exported) {
                const jsdoc = getLeadingJsDoc(stmt, sourceFile);
                if (!jsdoc) {
                    issues.push({
                        file: filePath,
                        line: stmtLine,
                        rule: 'missing-export-jsdoc',
                        message: `Exported declaration '${stmt.name.text}' is missing JSDoc.`,
                    });
                }
            }
            continue;
        }

        if (ts.isVariableStatement(stmt)) {
            const jsdoc = getLeadingJsDoc(stmt, sourceFile);
            const decls = stmt.declarationList.declarations;
            const firstName =
                decls[0] && ts.isIdentifier(decls[0].name)
                    ? decls[0].name.text
                    : '<variable>';
            if (exported && !jsdoc) {
                issues.push({
                    file: filePath,
                    line: stmtLine,
                    rule: 'missing-export-jsdoc',
                    message: `Exported symbol '${firstName}' is missing JSDoc.`,
                });
            } else if (
                jsdoc &&
                decls.length === 1 &&
                decls[0].initializer &&
                (ts.isArrowFunction(decls[0].initializer) ||
                    ts.isFunctionExpression(decls[0].initializer))
            ) {
                checkFunctionJsDoc(
                    decls[0].initializer,
                    firstName,
                    jsdoc,
                    filePath,
                    exported,
                    issues,
                );
            }
        }
    }

    return issues;
}

/**
 * Lint a list of TypeScript files on disk.
 * @param filePaths Absolute or relative file paths to check.
 * @param rootDir Base directory for formatting relative paths in diagnostics.
 * @returns Aggregated list of issues across all files.
 */
export function checkFiles(filePaths, rootDir = process.cwd()) {
    const allIssues = [];
    for (const filePath of filePaths) {
        const text = fs.readFileSync(filePath, 'utf8');
        const rel = path.relative(rootDir, filePath);
        allIssues.push(...checkSourceText(rel, text));
    }
    return allIssues;
}

function main() {
    const scriptDir = path.dirname(fileURLToPath(import.meta.url));
    const repoRoot = path.resolve(scriptDir, '..');
    const cliArgs = process.argv.slice(2);
    const targets =
        cliArgs.length > 0
            ? cliArgs.map((p) => path.resolve(process.cwd(), p))
            : collectTsFiles(path.join(repoRoot, 'src'));

    const issues = checkFiles(targets, repoRoot);
    if (issues.length > 0) {
        for (const issue of issues) {
            console.error(
                `${issue.file}:${issue.line} [${issue.rule}] ${issue.message}`,
            );
        }
        console.error(
            `\nDoc lint failed: ${issues.length} issue(s) across ${targets.length} file(s).`,
        );
        process.exit(1);
    }
    console.log(
        `Doc lint passed: ${targets.length} file(s) checked, 0 issues.`,
    );
}

const isDirectRun =
    process.argv[1] &&
    path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isDirectRun) {
    main();
}
