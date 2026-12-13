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

/** Diagnostic issue reported by the AST ESDoc/JSDoc linter. */
export interface DocLintIssue {
    file: string;
    line: number;
    rule: string;
    message: string;
}

interface LeadingJsDoc {
    text: string;
    line: number;
    pos: number;
    end: number;
}

interface ParsedJsDocTag {
    name: string;
    raw: string;
    rest: string;
}

interface ParsedJsDoc {
    summary: string;
    tags: ParsedJsDocTag[];
}

interface SignatureParam {
    index: number;
    name: string | null;
}

interface DocumentedParam {
    name: string;
    desc: string;
}

interface SubPropertyParam {
    rawName: string;
    desc: string;
}

type ReturnExpectation = 'none' | 'void' | 'promise-void' | 'value' | 'unknown';

type FunctionLikeNode =
    | ts.FunctionDeclaration
    | ts.FunctionExpression
    | ts.ArrowFunction
    | ts.MethodDeclaration
    | ts.ConstructorDeclaration
    | ts.GetAccessorDeclaration
    | ts.SetAccessorDeclaration;

// CommonMark fenced code block opener: backtick fences cannot contain backticks in the info string
// (so inline quadruple-backtick code spans like ```` ```mapview ```` at line start are NOT fences).
const FENCE_RE = /^(?:(`{3,})[^`]*$|(~{3,}).*$)/;
const REDUNDANT_TYPE_RE = /^@(?:param|returns?)\s+\{(?!@)[^}]+\}/;
const BARE_THROWS_ERROR_RE = /^@throws\s+Error(?:\s|$)/;
const EMPTY_LINK_RE = /\{@link\s*\}/;
const INLINE_CODE_SPAN_RE = /`[^`]*`/g;

/**
 * Recursively collect all `.ts` files under `dir`.
 * @param dir Directory path to walk.
 * @returns Sorted list of TypeScript file paths.
 */
export function collectTsFiles(dir: string): string[] {
    const results: string[] = [];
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
 * Extract the closest leading `/** ... * /` JSDoc comment attached to `node`,
 * ignoring top-of-file `@module` header blocks so they cannot mask an undocumented first export.
 * @param node AST node to inspect.
 * @param sourceFile Containing TypeScript source file.
 * @returns Raw comment text and 1-based starting line, or `null` if none.
 */
function getLeadingJsDoc(
    node: ts.Node,
    sourceFile: ts.SourceFile,
): LeadingJsDoc | null {
    const fullText = sourceFile.getFullText();
    const ranges = ts.getLeadingCommentRanges(fullText, node.getFullStart());
    if (!ranges || ranges.length === 0) return null;

    for (let i = ranges.length - 1; i >= 0; i--) {
        const range = ranges[i];
        if (range.kind !== ts.SyntaxKind.MultiLineCommentTrivia) continue;
        const text = fullText.slice(range.pos, range.end);
        if (!text.startsWith('/**') || text.startsWith('/***')) continue;
        if (hasModuleTag(text)) continue;
        const { line } = sourceFile.getLineAndCharacterOfPosition(range.pos);
        return { text, line: line + 1, pos: range.pos, end: range.end };
    }
    return null;
}

/**
 * Split a raw JSDoc block into cleaned content lines (handling LF and CRLF).
 * @param rawComment Raw `/** ... * /` comment text.
 * @returns Array of line strings stripped of leading `*` prefixes.
 */
function splitJsDocLines(rawComment: string): string[] {
    return rawComment
        .replace(/^\/\*\*/, '')
        .replace(/\*\/$/, '')
        .split(/\r?\n/)
        .map((line) => line.replace(/^\s*\*\s?/, ''));
}

/**
 * Parse JSDoc summary text and tag entries from a raw `/** ... * /` comment block,
 * ignoring Markdown fenced code blocks (` ``` ` / `~~~`) so code examples are never misread as tags.
 * @param rawComment Raw JSDoc comment text including delimiters.
 * @returns Parsed summary text and structured tag list.
 */
function parseJsDocComment(rawComment: string): ParsedJsDoc {
    const inner = splitJsDocLines(rawComment);
    const summaryLines: string[] = [];
    const tags: ParsedJsDocTag[] = [];
    let currentTag: ParsedJsDocTag | null = null;
    let activeFenceChar: string | null = null;
    let activeFenceLen = 0;

    for (const line of inner) {
        const trimmedStart = line.trimStart();
        const fenceMatch = trimmedStart.match(FENCE_RE);
        if (fenceMatch) {
            const fence = fenceMatch[1] ?? fenceMatch[2];
            const char = fence[0];
            if (activeFenceChar === null) {
                activeFenceChar = char;
                activeFenceLen = fence.length;
            } else if (
                char === activeFenceChar &&
                fence.length >= activeFenceLen &&
                trimmedStart.slice(fence.length).trim().length === 0
            ) {
                activeFenceChar = null;
                activeFenceLen = 0;
            }
            if (currentTag) {
                currentTag.rest = currentTag.rest
                    ? `${currentTag.rest}\n${line}`
                    : line;
            } else {
                summaryLines.push(line);
            }
            continue;
        }

        if (activeFenceChar !== null) {
            if (currentTag) {
                currentTag.rest = currentTag.rest
                    ? `${currentTag.rest}\n${line}`
                    : line;
            } else {
                summaryLines.push(line);
            }
            continue;
        }

        const tagMatch = trimmedStart.match(/^@([a-zA-Z]+)(?:\s+(.*))?$/);
        if (tagMatch) {
            if (currentTag) tags.push(currentTag);
            currentTag = {
                name: tagMatch[1],
                raw: trimmedStart,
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
 * Check whether a raw JSDoc comment contains an actual `@module <name>` tag
 * (ignoring mid-sentence prose mentions of `@module` and fenced code blocks).
 * @param rawComment Raw `/** ... * /` comment text.
 * @returns `true` if a non-empty `@module` tag is present.
 */
function hasModuleTag(rawComment: string): boolean {
    return parseJsDocComment(rawComment).tags.some(
        (tag) => tag.name === 'module' && /^@module\s+\S+/.test(tag.raw),
    );
}

/**
 * Check whether a function-like AST node contains a `return <expr>` statement
 * in its own direct body (without recursing into nested functions or classes).
 * @param body Function body AST node.
 * @returns `true` if a value-returning `return` statement exists.
 */
function bodyHasValueReturn(body: ts.ConciseBody | undefined): boolean {
    if (!body) return false;
    if (!ts.isBlock(body)) return true;

    let found = false;
    function visit(node: ts.Node): void {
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
 * @returns `'none'`, `'void'`, `'promise-void'`, `'value'`, or `'unknown'`.
 */
function classifyReturnExpectation(node: FunctionLikeNode): ReturnExpectation {
    if (
        ts.isConstructorDeclaration(node) ||
        ts.isSetAccessorDeclaration(node)
    ) {
        return 'none';
    }
    if (ts.isGetAccessorDeclaration(node)) {
        return 'value';
    }
    if ('asteriskToken' in node && node.asteriskToken) {
        return 'value';
    }

    const isAsync = Boolean(
        ts.canHaveModifiers(node) &&
        ts
            .getModifiers(node)
            ?.some((m) => m.kind === ts.SyntaxKind.AsyncKeyword),
    );

    if (node.type) {
        if (node.type.kind === ts.SyntaxKind.NeverKeyword) {
            return 'none';
        }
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
function isExported(node: ts.Node): boolean {
    return Boolean(
        ts.canHaveModifiers(node) &&
        ts
            .getModifiers(node)
            ?.some((m) => m.kind === ts.SyntaxKind.ExportKeyword),
    );
}

/**
 * Check whether a class member is `private`, `protected`, or an ES2022 `#private` identifier.
 * @param member Class element node.
 * @returns `true` if non-public.
 */
function isNonPublicMember(member: ts.ClassElement): boolean {
    if (
        'name' in member &&
        member.name &&
        ts.isPrivateIdentifier(member.name)
    ) {
        return true;
    }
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
 * Validate raw JSDoc tag syntax (redundant `{Type}`, bare `@throws Error`, empty `{@link}`),
 * skipping fenced code blocks and inline backtick spans so prose examples do not false-positive.
 * @param rawComment Raw JSDoc block text.
 * @param filePath File path for diagnostics.
 * @param startLine 1-based starting line of the comment.
 * @param issues Mutable list to append diagnostics to.
 */
function checkCommentTagHygiene(
    rawComment: string,
    filePath: string,
    startLine: number,
    issues: DocLintIssue[],
): void {
    const lines = splitJsDocLines(rawComment);
    let activeFenceChar: string | null = null;
    let activeFenceLen = 0;

    for (let i = 0; i < lines.length; i++) {
        const trimmedStart = lines[i].trimStart();
        const lineNum = startLine + i;

        const fenceMatch = trimmedStart.match(FENCE_RE);
        if (fenceMatch) {
            const fence = fenceMatch[1] ?? fenceMatch[2];
            const char = fence[0];
            if (activeFenceChar === null) {
                activeFenceChar = char;
                activeFenceLen = fence.length;
            } else if (
                char === activeFenceChar &&
                fence.length >= activeFenceLen &&
                trimmedStart.slice(fence.length).trim().length === 0
            ) {
                activeFenceChar = null;
                activeFenceLen = 0;
            }
            continue;
        }
        if (activeFenceChar !== null) continue;

        const withoutInlineCode = trimmedStart.replace(
            INLINE_CODE_SPAN_RE,
            '_',
        );

        if (REDUNDANT_TYPE_RE.test(withoutInlineCode)) {
            issues.push({
                file: filePath,
                line: lineNum,
                rule: 'redundant-jsdoc-type',
                message:
                    'Do not duplicate TypeScript types in @param/@returns `{Type}` braces.',
            });
        }
        if (BARE_THROWS_ERROR_RE.test(withoutInlineCode)) {
            issues.push({
                file: filePath,
                line: lineNum,
                rule: 'bare-throws',
                message:
                    'Use `@throws When/If ...` or `@throws {Error} ...` instead of bare `@throws Error`.',
            });
        }
        if (EMPTY_LINK_RE.test(withoutInlineCode)) {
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
 * Verify that a non-function JSDoc block actually contains a summary or tags.
 * @param symbolName Human-readable declaration name.
 * @param jsdoc Leading JSDoc descriptor.
 * @param filePath File path for diagnostics.
 * @param issues Mutable list to append diagnostics to.
 */
function checkNonEmptyJsDoc(
    symbolName: string,
    jsdoc: LeadingJsDoc,
    filePath: string,
    issues: DocLintIssue[],
): void {
    const parsed = parseJsDocComment(jsdoc.text);
    if (!parsed.summary && parsed.tags.length === 0) {
        issues.push({
            file: filePath,
            line: jsdoc.line,
            rule: 'empty-jsdoc',
            message: `JSDoc on '${symbolName}' has no description.`,
        });
    }
}

/**
 * Validate `@param` and `@returns` tags on a documented function-like AST node.
 * Validates all named parameters by exact name/order even when other parameters are destructured.
 * @param fnNode Function, method, constructor, getter, setter, or arrow function.
 * @param symbolName Human-readable symbol name for error messages.
 * @param jsdoc Parsed JSDoc object (`{ text, line }`).
 * @param filePath File path for diagnostics.
 * @param requireReturns Whether non-void returns require an explicit `@returns` tag.
 * @param issues Mutable list to append diagnostics to.
 */
function checkFunctionJsDoc(
    fnNode: FunctionLikeNode,
    symbolName: string,
    jsdoc: LeadingJsDoc,
    filePath: string,
    requireReturns: boolean,
    issues: DocLintIssue[],
): void {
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
    const sigParams: SignatureParam[] = (fnNode.parameters ?? [])
        .filter((p) => !(ts.isIdentifier(p.name) && p.name.text === 'this'))
        .map((p, idx) => ({
            index: idx,
            name: ts.isIdentifier(p.name) ? p.name.text : null,
        }));

    const sigNameToIndex = new Map<string, number>();
    const destructuredIndices: number[] = [];
    for (const p of sigParams) {
        if (p.name !== null) {
            sigNameToIndex.set(p.name, p.index);
        } else {
            destructuredIndices.push(p.index);
        }
    }

    // Collect top-level @param tags and dotted sub-property @param tags
    const docParams: DocumentedParam[] = [];
    const seenDocParams = new Set<string>();
    const subPropertyTags: SubPropertyParam[] = [];

    for (const tag of parsed.tags) {
        if (tag.name !== 'param') continue;
        const m = tag.rest.match(
            /^(\[)?(\.\.\.)?([A-Za-z0-9_$.]+)(?:=[^\]]*)?\]?(?:\s+-\s+|\s+)?(.*)$/,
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
        const rawName = m[3];
        const desc = (m[4] ?? '').trim();

        if (rawName.includes('.')) {
            subPropertyTags.push({ rawName, desc });
            if (!desc) {
                issues.push({
                    file: filePath,
                    line: jsdoc.line,
                    rule: 'empty-param-desc',
                    message: `@param '${rawName}' on '${symbolName}' is missing a description.`,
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
    }

    // Validate sub-property root names against named params or documented destructured aliases
    const destructuredDocNames = new Set<string>();
    let destructuredCursor = 0;
    for (const dp of docParams) {
        if (!sigNameToIndex.has(dp.name)) {
            if (destructuredCursor < destructuredIndices.length) {
                destructuredDocNames.add(dp.name);
                destructuredCursor++;
            } else {
                issues.push({
                    file: filePath,
                    line: jsdoc.line,
                    rule: 'unknown-param',
                    message: `@param '${dp.name}' on '${symbolName}' does not match any parameter in signature.`,
                });
            }
        }
    }

    for (const sub of subPropertyTags) {
        const rootName = sub.rawName.split('.')[0];
        if (
            !sigNameToIndex.has(rootName) &&
            !destructuredDocNames.has(rootName)
        ) {
            issues.push({
                file: filePath,
                line: jsdoc.line,
                rule: 'unknown-param',
                message: `@param '${sub.rawName}' on '${symbolName}' does not match any parameter.`,
            });
        }
    }

    // Every named parameter must be documented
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

    // If destructured parameters exist, total top-level @param count must cover them
    if (destructuredIndices.length > 0 && docParams.length < sigParams.length) {
        issues.push({
            file: filePath,
            line: jsdoc.line,
            rule: 'missing-param',
            message: `'${symbolName}' documents ${docParams.length} parameter(s), expected ${sigParams.length}.`,
        });
    }

    // Check parameter order for all named parameters (and destructured placeholders in slot order)
    let prevIndex = -1;
    let slotCursor = 0;
    for (const dp of docParams) {
        let idx = sigNameToIndex.get(dp.name);
        if (idx === undefined && destructuredDocNames.has(dp.name)) {
            idx = destructuredIndices[slotCursor++];
        }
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
export function checkSourceText(
    filePath: string,
    sourceText: string,
): DocLintIssue[] {
    const issues: DocLintIssue[] = [];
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
        if (!hasModuleTag(headerText)) {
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
    const visitedCommentStarts = new Set<number>();
    function scanAllComments(node: ts.Node): void {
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

    // Collect local identifiers exported via `export { localName }` (without `from`)
    const locallyReExportedNames = new Set<string>();
    for (const stmt of sourceFile.statements) {
        if (
            ts.isExportDeclaration(stmt) &&
            !stmt.moduleSpecifier &&
            stmt.exportClause &&
            ts.isNamedExports(stmt.exportClause)
        ) {
            for (const elem of stmt.exportClause.elements) {
                locallyReExportedNames.add(
                    elem.propertyName?.text ?? elem.name.text,
                );
            }
        }
    }

    // 3. Check top-level declarations and exported class members
    const documentedFunctionOverloads = new Set<string>();

    for (const stmt of sourceFile.statements) {
        const { line: stmtLine0 } = sourceFile.getLineAndCharacterOfPosition(
            stmt.getStart(sourceFile),
        );
        const stmtLine = stmtLine0 + 1;

        if (ts.isFunctionDeclaration(stmt)) {
            const name = stmt.name?.text ?? '<default>';
            const exported =
                isExported(stmt) ||
                Boolean(
                    stmt.name && locallyReExportedNames.has(stmt.name.text),
                );
            const jsdoc = getLeadingJsDoc(stmt, sourceFile);
            const hasPriorDocumentedOverload =
                stmt.name !== undefined &&
                documentedFunctionOverloads.has(stmt.name.text);

            if (jsdoc && stmt.name && !stmt.body) {
                documentedFunctionOverloads.add(stmt.name.text);
            }

            if (exported && !jsdoc && !hasPriorDocumentedOverload) {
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
            const className = stmt.name?.text ?? '<default class>';
            const exported =
                isExported(stmt) ||
                Boolean(
                    stmt.name && locallyReExportedNames.has(stmt.name.text),
                );
            const classJsDoc = getLeadingJsDoc(stmt, sourceFile);
            if (exported && !classJsDoc) {
                issues.push({
                    file: filePath,
                    line: stmtLine,
                    rule: 'missing-export-jsdoc',
                    message: `Exported class '${className}' is missing JSDoc.`,
                });
            } else if (classJsDoc) {
                checkNonEmptyJsDoc(className, classJsDoc, filePath, issues);
            }

            const documentedMethodOverloads = new Set<string>();
            for (const member of stmt.members) {
                const isFnMember =
                    ts.isMethodDeclaration(member) ||
                    ts.isConstructorDeclaration(member) ||
                    ts.isGetAccessorDeclaration(member) ||
                    ts.isSetAccessorDeclaration(member);
                if (!isFnMember) continue;

                const nonPublic = isNonPublicMember(member);
                const isStatic = Boolean(
                    ts
                        .getModifiers(member)
                        ?.some((m) => m.kind === ts.SyntaxKind.StaticKeyword),
                );
                const rawMemberKey = ts.isConstructorDeclaration(member)
                    ? 'constructor'
                    : (member.name?.getText(sourceFile) ?? '<member>');
                const overloadKey = isStatic
                    ? `static:${rawMemberKey}`
                    : rawMemberKey;
                const memberName = `${className}.${rawMemberKey}`;
                const memberJsDoc = getLeadingJsDoc(member, sourceFile);
                const { line: mLine0 } =
                    sourceFile.getLineAndCharacterOfPosition(
                        member.getStart(sourceFile),
                    );
                const isOverloadableMember =
                    ts.isMethodDeclaration(member) ||
                    ts.isConstructorDeclaration(member);
                const isOverloadSig = isOverloadableMember && !member.body;
                const hasPriorOverload =
                    isOverloadableMember &&
                    documentedMethodOverloads.has(overloadKey);

                if (memberJsDoc && isOverloadSig) {
                    documentedMethodOverloads.add(overloadKey);
                }

                if (
                    exported &&
                    !nonPublic &&
                    !memberJsDoc &&
                    !hasPriorOverload
                ) {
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
            const exported =
                isExported(stmt) || locallyReExportedNames.has(stmt.name.text);
            if (exported) {
                const jsdoc = getLeadingJsDoc(stmt, sourceFile);
                if (!jsdoc) {
                    issues.push({
                        file: filePath,
                        line: stmtLine,
                        rule: 'missing-export-jsdoc',
                        message: `Exported declaration '${stmt.name.text}' is missing JSDoc.`,
                    });
                } else {
                    checkNonEmptyJsDoc(stmt.name.text, jsdoc, filePath, issues);
                }
            }
            continue;
        }

        if (ts.isExportAssignment(stmt) && !stmt.isExportEquals) {
            const expr = stmt.expression;
            if (ts.isArrowFunction(expr) || ts.isFunctionExpression(expr)) {
                const jsdoc = getLeadingJsDoc(stmt, sourceFile);
                if (!jsdoc) {
                    issues.push({
                        file: filePath,
                        line: stmtLine,
                        rule: 'missing-export-jsdoc',
                        message: 'Default exported function is missing JSDoc.',
                    });
                } else {
                    checkFunctionJsDoc(
                        expr,
                        'default',
                        jsdoc,
                        filePath,
                        true,
                        issues,
                    );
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
            const exported =
                isExported(stmt) ||
                decls.some(
                    (d) =>
                        ts.isIdentifier(d.name) &&
                        locallyReExportedNames.has(d.name.text),
                );
            if (exported && !jsdoc) {
                issues.push({
                    file: filePath,
                    line: stmtLine,
                    rule: 'missing-export-jsdoc',
                    message: `Exported symbol '${firstName}' is missing JSDoc.`,
                });
            } else if (jsdoc) {
                if (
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
                } else if (exported) {
                    checkNonEmptyJsDoc(firstName, jsdoc, filePath, issues);
                }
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
export function checkFiles(
    filePaths: readonly string[],
    rootDir = process.cwd(),
): DocLintIssue[] {
    const allIssues: DocLintIssue[] = [];
    for (const filePath of filePaths) {
        const text = fs.readFileSync(filePath, 'utf8');
        const rel = path.relative(rootDir, filePath);
        allIssues.push(...checkSourceText(rel, text));
    }
    return allIssues;
}

/**
 * Expand CLI file/directory arguments into concrete `.ts` file paths.
 * @param cliArgs Raw CLI path arguments.
 * @param repoRoot Repository root directory.
 * @returns Resolved list of `.ts` file paths.
 */
function resolveCliTargets(
    cliArgs: readonly string[],
    repoRoot: string,
): string[] {
    if (cliArgs.length === 0) {
        return collectTsFiles(path.join(repoRoot, 'src'));
    }
    const targets: string[] = [];
    for (const arg of cliArgs) {
        const abs = path.resolve(process.cwd(), arg);
        let stat: fs.Stats;
        try {
            stat = fs.statSync(abs);
        } catch {
            console.error(`Doc lint error: path not found: ${arg}`);
            process.exit(2);
        }
        if (stat.isDirectory()) {
            targets.push(...collectTsFiles(abs));
        } else if (stat.isFile()) {
            targets.push(abs);
        } else {
            console.error(`Doc lint error: unsupported path: ${arg}`);
            process.exit(2);
        }
    }
    return targets;
}

function main(): void {
    const cliArgs = process.argv.slice(2);
    if (cliArgs.includes('-h') || cliArgs.includes('--help')) {
        console.log(
            'Usage: oxnode scripts/check-docs.ts [file-or-dir ...]\n\nLints TypeScript files for @module headers and accurate JSDoc/ESDoc tags. Defaults to `src/`.',
        );
        process.exit(0);
    }
    const unknownFlag = cliArgs.find((a) => a.startsWith('-'));
    if (unknownFlag) {
        console.error(`Doc lint error: unknown option '${unknownFlag}'.`);
        process.exit(2);
    }

    const scriptDir = path.dirname(fileURLToPath(import.meta.url));
    const repoRoot = path.resolve(scriptDir, '..');
    const targets = resolveCliTargets(cliArgs, repoRoot);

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

/**
 * Determine whether this module was invoked directly as a CLI script,
 * resolving symlinks and handling Windows drive-letter casing.
 * @returns `true` if executed directly via `oxnode scripts/check-docs.ts`.
 */
function isInvokedDirectly(): boolean {
    if (!process.argv[1]) return false;
    try {
        const invoked = fs.realpathSync(path.resolve(process.argv[1]));
        const selfPath = fs.realpathSync(fileURLToPath(import.meta.url));
        if (process.platform === 'win32') {
            return invoked.toLowerCase() === selfPath.toLowerCase();
        }
        return invoked === selfPath;
    } catch {
        return false;
    }
}

if (isInvokedDirectly()) {
    main();
}
