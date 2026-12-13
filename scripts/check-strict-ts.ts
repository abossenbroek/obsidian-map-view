/**
 * @module check-strict-ts
 *
 * Scoped strict TypeScript compiler gate enforcing `tsconfig.strict.json`
 * (`"strict": true`) exclusively across the modernized Pure-WebGL v7.0 modules
 * and automation scripts without triggering false failures in legacy transitive
 * imports outside the strict allowlist.
 *
 * Reads `tsconfig.strict.json` via the TypeScript Compiler API
 * (`ts.readConfigFile` + `ts.parseJsonConfigFileContent`), constructs a full
 * typechecking program, and collects `ts.getPreEmitDiagnostics(program, sf)`
 * strictly for every `SourceFile` whose normalized path matches `parsed.fileNames`.
 */

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';

/** Summary returned by {@link runStrictTypecheck}. */
export interface StrictTypecheckResult {
    /** Number of strict-mode source files verified from `tsconfig.strict.json`. */
    strictFileCount: number;
    /** Pre-emit diagnostics collected strictly from the scoped strict files and config parsing. */
    diagnostics: readonly ts.Diagnostic[];
}

/**
 * Normalize a filesystem path for deterministic set membership checks across
 * case-sensitive (Linux) and case-insensitive (macOS/Windows) filesystems.
 *
 * @param filePath Raw file path returned by TypeScript or Node path helpers.
 * @returns Normalized absolute path string.
 */
function normalizeSourcePath(filePath: string): string {
    const resolved = path.resolve(filePath);
    return ts.sys.useCaseSensitiveFileNames ? resolved : resolved.toLowerCase();
}

/**
 * Create a `ts.FormatDiagnosticsHost` rooted at `repoRoot` for human-readable
 * compiler diagnostics.
 *
 * @param repoRoot Repository root directory.
 * @returns Configured TypeScript diagnostic formatting host.
 */
function createFormatHost(repoRoot: string): ts.FormatDiagnosticsHost {
    return {
        getCurrentDirectory: () => repoRoot,
        getCanonicalFileName: (fileName) =>
            ts.sys.useCaseSensitiveFileNames
                ? fileName
                : fileName.toLowerCase(),
        getNewLine: () => ts.sys.newLine,
    };
}

/**
 * Execute strict TypeScript checking for every file included by `tsconfigPath`,
 * collecting diagnostics strictly for `parsed.fileNames` plus any config errors.
 *
 * @param tsconfigPath Absolute path to `tsconfig.strict.json`.
 * @returns Strict file count and scoped compiler diagnostics.
 */
export function runStrictTypecheck(
    tsconfigPath: string,
): StrictTypecheckResult {
    const configDir = path.dirname(tsconfigPath);
    const configRead = ts.readConfigFile(tsconfigPath, (filePath) =>
        ts.sys.readFile(filePath),
    );
    if (configRead.error) {
        return { strictFileCount: 0, diagnostics: [configRead.error] };
    }

    const parsed = ts.parseJsonConfigFileContent(
        configRead.config,
        ts.sys,
        configDir,
        undefined,
        tsconfigPath,
    );
    if (parsed.errors.length > 0) {
        return {
            strictFileCount: parsed.fileNames.length,
            diagnostics: parsed.errors,
        };
    }

    const strictFileSet = new Set<string>(
        parsed.fileNames.map((fileName) => normalizeSourcePath(fileName)),
    );
    if (strictFileSet.size === 0) {
        throw new Error(
            `No TypeScript files matched "${tsconfigPath}" include patterns.`,
        );
    }

    const program = ts.createProgram({
        rootNames: parsed.fileNames,
        options: {
            ...parsed.options,
            noEmit: true,
        },
    });

    const diagnostics: ts.Diagnostic[] = [];
    let checkedFiles = 0;

    for (const sourceFile of program.getSourceFiles()) {
        if (!strictFileSet.has(normalizeSourcePath(sourceFile.fileName))) {
            continue;
        }
        checkedFiles++;
        diagnostics.push(...ts.getPreEmitDiagnostics(program, sourceFile));
    }

    return {
        strictFileCount: checkedFiles,
        diagnostics,
    };
}

/**
 * CLI entry point executing the strict TypeScript gate against the repository's
 * `tsconfig.strict.json` and exiting `0` on pass or `1` on any strict diagnostic.
 */
function main(): void {
    const scriptDir = path.dirname(fileURLToPath(import.meta.url));
    const repoRoot = path.resolve(scriptDir, '..');
    const tsconfigPath = path.join(repoRoot, 'tsconfig.strict.json');

    const result = runStrictTypecheck(tsconfigPath);
    if (result.diagnostics.length > 0) {
        const formatHost = createFormatHost(repoRoot);
        const formatted = ts.formatDiagnosticsWithColorAndContext(
            result.diagnostics,
            formatHost,
        );
        console.error(formatted.trimEnd());
        console.error(
            `\nStrict TypeScript check FAILED (${result.strictFileCount} strict files, ${result.diagnostics.length} error(s))`,
        );
        process.exit(1);
    }

    console.log(
        `Strict TypeScript check PASSED (${result.strictFileCount} strict files, 0 errors)`,
    );
}

/**
 * Determine whether this module was invoked directly as a CLI script,
 * resolving symlinks and handling Windows drive-letter casing.
 *
 * @returns `true` if executed directly via `oxnode scripts/check-strict-ts.ts`.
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
