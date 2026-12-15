/**
 * @module check-changelog
 *
 * Automated changelog and version-parity gate executed via `oxnode`
 * (`npm run changelog-check` and `npm run doc-lint`) in local checks,
 * pull-request CI, and release workflows.
 *
 * Enforces five invariants:
 * 1. `manifest.json` and `package.json` declare valid, untrimmed-clean SemVer
 *    `version` strings and match each other exactly.
 * 2. `CHANGELOG.md` contains a unique `## <version>` release heading
 *    (optionally followed by a date or qualifier such as `— YYYY-MM-DD`),
 *    ignoring fenced code blocks.
 * 3. That release section is the first released version heading in
 *    `CHANGELOG.md`; an optional `## Unreleased` section may appear at most
 *    once and strictly above all released version headings.
 * 4. That release section documents at least one non-empty Markdown bullet
 *    (`- ...` or `* ...`) outside fenced code blocks before the next `## `.
 * 5. When invoked with `--base-ref <ref>`, any branch diff modifying `src/`,
 *    `styles.css`, `manifest.json`, or `package.json` must also modify
 *    `CHANGELOG.md` (unless `--skip-diff-check` is passed).
 */

import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

/** Optional PR-diff enforcement inputs accepted by {@link validateChangelog}. */
export interface ChangelogCheckOptions {
    /**
     * Repository-relative file paths changed in the current PR/branch.
     * When provided, modifying any runtime/release file requires `CHANGELOG.md`
     * to appear in the changed-files list as well.
     */
    changedFiles?: readonly string[];
}

/** Parsed CLI flags returned by {@link parseCliArgs}. */
export interface ChangelogCliArgs {
    /** Git ref passed via `--base-ref <ref>` or `--base-ref=<ref>`, or `null`. */
    baseRef: string | null;
    /** Whether `--skip-diff-check` was explicitly provided. */
    skipDiffCheck: boolean;
}

/** Result returned by {@link validateChangelog}. */
export interface ChangelogCheckResult {
    /** Whether every version-parity and changelog invariant passed. */
    ok: boolean;
    /** Version string read from `manifest.json` (when present). */
    manifestVersion: string | null;
    /** Version string read from `package.json` (when present). */
    packageVersion: string | null;
    /** Number of bullet entries found under the active version heading. */
    bulletCount: number;
    /** Human-readable violation messages (empty when `ok === true`). */
    errors: string[];
}

/** Strict SemVer pattern accepting `MAJOR.MINOR.PATCH` with optional prerelease/build tags and no surrounding whitespace. */
const SEMVER_RE = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/;

/**
 * Determine whether a repository-relative path represents a user-facing plugin
 * or release file whose modification requires a `CHANGELOG.md` update.
 *
 * @param relPath Repository-relative path (POSIX or Windows separators).
 * @returns `true` if modifying this path requires updating `CHANGELOG.md`.
 */
export function requiresChangelogUpdate(relPath: string): boolean {
    const normalized = relPath.replace(/\\/g, '/').replace(/^\.\//, '');
    return (
        normalized.startsWith('src/') ||
        normalized === 'styles.css' ||
        normalized === 'manifest.json' ||
        normalized === 'package.json'
    );
}

/**
 * Parse and strictly validate CLI arguments for `scripts/check-changelog.ts`.
 * Throws a descriptive error on unknown flags, missing `--base-ref` values, or
 * option-like `--base-ref` values starting with `-`.
 *
 * @param argv Raw CLI arguments (`process.argv.slice(2)`).
 * @returns Validated CLI configuration.
 */
export function parseCliArgs(argv: readonly string[]): ChangelogCliArgs {
    let baseRef: string | null = null;
    let skipDiffCheck = false;

    const validateRef = (value: string | undefined): string => {
        if (!value || value.trim().length === 0) {
            throw new Error(
                'Option "--base-ref" requires a non-empty git ref.',
            );
        }
        if (value.startsWith('-')) {
            throw new Error(
                `Invalid "--base-ref" value "${value}": git ref must not start with "-".`,
            );
        }
        return value;
    };

    for (let i = 0; i < argv.length; i++) {
        const arg = argv[i] ?? '';
        if (arg === '--base-ref') {
            baseRef = validateRef(argv[i + 1]);
            i++;
        } else if (arg.startsWith('--base-ref=')) {
            baseRef = validateRef(arg.slice('--base-ref='.length));
        } else if (arg === '--skip-diff-check') {
            skipDiffCheck = true;
        } else {
            throw new Error(
                `Unknown argument "${arg}". Supported options: --base-ref <ref>, --skip-diff-check.`,
            );
        }
    }

    return { baseRef, skipDiffCheck };
}

/**
 * Read and parse a JSON file's top-level `version` field as an exact SemVer string.
 *
 * @param filePath Absolute path to `manifest.json` or `package.json`.
 * @param label Human-readable file label for error reporting.
 * @param errors Mutable error accumulator.
 * @returns Parsed `version` string, or `null` if missing/invalid.
 */
function readJsonVersion(
    filePath: string,
    label: string,
    errors: string[],
): string | null {
    if (!fs.existsSync(filePath)) {
        errors.push(`Missing required file: ${label}`);
        return null;
    }
    let parsed: unknown;
    try {
        parsed = JSON.parse(fs.readFileSync(filePath, 'utf8'));
    } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        errors.push(`Failed to parse ${label}: ${msg}`);
        return null;
    }
    if (
        typeof parsed !== 'object' ||
        parsed === null ||
        typeof (parsed as { version?: unknown }).version !== 'string'
    ) {
        errors.push(`${label} must declare a string "version" field.`);
        return null;
    }
    const version = (parsed as { version: string }).version;
    if (!SEMVER_RE.test(version)) {
        errors.push(
            `${label} version "${version}" is not a valid SemVer string (expected MAJOR.MINOR.PATCH without surrounding whitespace).`,
        );
        return null;
    }
    return version;
}

/**
 * Extract the heading token (first whitespace-delimited word after `## `,
 * stripping optional `[...]` brackets or leading `v`) from an H2 line.
 *
 * @param headingText Text after `## ` on a Markdown H2 line.
 * @returns Normalized heading token (e.g., `"7.1.0"` or `"Unreleased"`).
 */
function extractHeadingVersionToken(headingText: string): string {
    const trimmed = headingText.trim();
    const firstToken = trimmed.split(/\s+/)[0] ?? '';
    const unbracketed = firstToken.replace(/^\[|\]$/g, '');
    return unbracketed.replace(/^v(?=\d)/i, '');
}

/**
 * Validate `manifest.json`, `package.json`, and `CHANGELOG.md` inside
 * `repoRoot`, optionally checking a PR's changed-file list for required
 * `CHANGELOG.md` updates.
 *
 * @param repoRoot Repository root directory containing `manifest.json`,
 * `package.json`, and `CHANGELOG.md`.
 * @param options Optional PR-diff enforcement inputs.
 * @returns Structured validation result with any detected errors.
 */
export function validateChangelog(
    repoRoot: string,
    options?: ChangelogCheckOptions,
): ChangelogCheckResult {
    const errors: string[] = [];
    const manifestVersion = readJsonVersion(
        path.join(repoRoot, 'manifest.json'),
        'manifest.json',
        errors,
    );
    const packageVersion = readJsonVersion(
        path.join(repoRoot, 'package.json'),
        'package.json',
        errors,
    );

    if (
        manifestVersion !== null &&
        packageVersion !== null &&
        manifestVersion !== packageVersion
    ) {
        errors.push(
            `Version mismatch: manifest.json (${manifestVersion}) !== package.json (${packageVersion}).`,
        );
    }

    const changelogPath = path.join(repoRoot, 'CHANGELOG.md');
    if (!fs.existsSync(changelogPath)) {
        errors.push('Missing required file: CHANGELOG.md');
        return {
            ok: false,
            manifestVersion,
            packageVersion,
            bulletCount: 0,
            errors,
        };
    }

    if (options?.changedFiles) {
        const normalizedFiles = options.changedFiles.map((f) =>
            f.replace(/\\/g, '/').replace(/^\.\//, ''),
        );
        const triggers = normalizedFiles.filter((f) =>
            requiresChangelogUpdate(f),
        );
        const touchedChangelog = normalizedFiles.includes('CHANGELOG.md');
        if (triggers.length > 0 && !touchedChangelog) {
            const sample = triggers.slice(0, 5).join(', ');
            const suffix =
                triggers.length > 5 ? ` (+${triggers.length - 5} more)` : '';
            errors.push(
                `PR modifies plugin/release files (${sample}${suffix}) without updating CHANGELOG.md. Add an entry under the active version or "## Unreleased" (see CONTRIBUTING.md).`,
            );
        }
    }

    const raw = fs.readFileSync(changelogPath, 'utf8');
    const lines = raw.split(/\r?\n/);

    interface H2Section {
        token: string;
        rawHeading: string;
        lineIndex: number;
        bulletCount: number;
    }

    const sections: H2Section[] = [];
    let current: H2Section | null = null;
    let activeFence: { char: '`' | '~'; len: number } | null = null;

    for (let i = 0; i < lines.length; i++) {
        const line = lines[i] ?? '';
        const trimmedStart = line.trimStart();
        const leadingSpaces = line.length - trimmedStart.length;
        if (leadingSpaces <= 3) {
            if (activeFence === null) {
                const openMatch = /^(?:(`{3,})[^`]*$|(~{3,}).*$)/.exec(
                    trimmedStart,
                );
                if (openMatch) {
                    const marker = openMatch[1] ?? openMatch[2] ?? '';
                    activeFence = {
                        char: marker[0] as '`' | '~',
                        len: marker.length,
                    };
                    continue;
                }
            } else {
                const closeRe =
                    activeFence.char === '`'
                        ? /^(`{3,})(.*)$/
                        : /^(~{3,})(.*)$/;
                const closeMatch = closeRe.exec(trimmedStart);
                if (
                    closeMatch &&
                    (closeMatch[1]?.length ?? 0) >= activeFence.len &&
                    (closeMatch[2]?.trim().length ?? 0) === 0
                ) {
                    activeFence = null;
                    continue;
                }
            }
        }
        if (activeFence !== null) {
            continue;
        }

        const h2Match = /^##\s+(.+)$/.exec(line);
        if (h2Match) {
            const rawHeading = (h2Match[1] ?? '').trim();
            current = {
                token: extractHeadingVersionToken(rawHeading),
                rawHeading,
                lineIndex: i + 1,
                bulletCount: 0,
            };
            sections.push(current);
            continue;
        }
        if (current && /^\s*[-*]\s+\S/.test(line)) {
            current.bulletCount++;
        }
    }

    // Validate Unreleased placement and uniqueness, plus unique release headings.
    const seenTokens = new Map<string, number>();
    for (let idx = 0; idx < sections.length; idx++) {
        const sec = sections[idx];
        if (!sec) continue;
        const normalizedKey = sec.token.toLowerCase();
        if (normalizedKey === 'unreleased' && idx > 0) {
            errors.push(
                `CHANGELOG.md "## ${sec.rawHeading}" (line ${sec.lineIndex}) must appear above all released version headings.`,
            );
        }
        const prevLine = seenTokens.get(normalizedKey);
        if (prevLine !== undefined) {
            errors.push(
                `CHANGELOG.md contains duplicate "## ${sec.token}" heading at line ${sec.lineIndex} (first seen at line ${prevLine}).`,
            );
        } else {
            seenTokens.set(normalizedKey, sec.lineIndex);
        }
    }

    if (manifestVersion === null) {
        return {
            ok: false,
            manifestVersion,
            packageVersion,
            bulletCount: 0,
            errors,
        };
    }

    const releasedSections = sections.filter(
        (s) => s.token.toLowerCase() !== 'unreleased',
    );
    const matchingSection = releasedSections.find(
        (s) => s.token === manifestVersion,
    );

    if (!matchingSection) {
        errors.push(
            `CHANGELOG.md is missing a "## ${manifestVersion}" heading matching manifest.json.`,
        );
        return {
            ok: false,
            manifestVersion,
            packageVersion,
            bulletCount: 0,
            errors,
        };
    }

    const firstReleased = releasedSections[0];
    if (firstReleased && firstReleased.token !== manifestVersion) {
        errors.push(
            `CHANGELOG.md top released heading is "## ${firstReleased.rawHeading}" (line ${firstReleased.lineIndex}), expected "## ${manifestVersion}" at the top (below optional "## Unreleased").`,
        );
    }

    if (matchingSection.bulletCount === 0) {
        errors.push(
            `CHANGELOG.md section "## ${matchingSection.rawHeading}" (line ${matchingSection.lineIndex}) must contain at least one non-empty bullet entry.`,
        );
    }

    return {
        ok: errors.length === 0,
        manifestVersion,
        packageVersion,
        bulletCount: matchingSection.bulletCount,
        errors,
    };
}

/**
 * List repository-relative files changed between `baseRef` and `HEAD` via
 * NUL-delimited `git -c core.quotePath=false diff --name-only -z <baseRef>...HEAD`.
 *
 * @param repoRoot Repository root directory.
 * @param baseRef Validated git ref not starting with `-` (e.g., `origin/master`).
 * @returns Array of changed repository-relative file paths.
 */
function listChangedFilesSince(repoRoot: string, baseRef: string): string[] {
    if (baseRef.startsWith('-')) {
        throw new Error(`Refusing option-like git ref "${baseRef}".`);
    }
    const out = execFileSync(
        'git',
        [
            '-c',
            'core.quotePath=false',
            'diff',
            '--name-only',
            '-z',
            `${baseRef}...HEAD`,
            '--',
        ],
        {
            cwd: repoRoot,
            encoding: 'utf8',
        },
    );
    return out.split('\0').filter((entry) => entry.length > 0);
}

/**
 * Determine whether this script was invoked directly as the Node/Oxc entry
 * point (normalizing symlinks and Windows drive-letter casing).
 *
 * @returns `true` when executed directly from the CLI.
 */
function isInvokedDirectly(): boolean {
    const entry = process.argv[1];
    if (!entry) return false;
    try {
        const realEntry = fs.realpathSync(entry);
        const realSelf = fs.realpathSync(fileURLToPath(import.meta.url));
        return process.platform === 'win32'
            ? realEntry.toLowerCase() === realSelf.toLowerCase()
            : realEntry === realSelf;
    } catch {
        return false;
    }
}

/**
 * CLI entry point running {@link validateChangelog} against the repository root.
 */
function main(): void {
    const scriptDir = path.dirname(fileURLToPath(import.meta.url));
    const repoRoot = path.resolve(scriptDir, '..');

    let parsed: ChangelogCliArgs;
    try {
        parsed = parseCliArgs(process.argv.slice(2));
    } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        console.error(`Changelog check USAGE ERROR: ${msg}`);
        process.exit(2);
    }

    const options: ChangelogCheckOptions = {};
    if (parsed.baseRef && !parsed.skipDiffCheck) {
        try {
            options.changedFiles = listChangedFilesSince(
                repoRoot,
                parsed.baseRef,
            );
        } catch (err) {
            const msg = err instanceof Error ? err.message : String(err);
            console.error(
                `Changelog check FAILED: unable to compute git diff against "${parsed.baseRef}": ${msg}`,
            );
            process.exit(1);
        }
    }

    const result = validateChangelog(repoRoot, options);

    if (!result.ok) {
        console.error('Changelog check FAILED:');
        for (const err of result.errors) {
            console.error(`  - ${err}`);
        }
        process.exit(1);
    }

    const diffSummary = options.changedFiles
        ? `, diff check verified across ${options.changedFiles.length} changed file(s)`
        : '';
    console.log(
        `Changelog check PASSED (v${result.manifestVersion}: ${result.bulletCount} bullet entries documented in CHANGELOG.md${diffSummary})`,
    );
}

if (isInvokedDirectly()) {
    main();
}
