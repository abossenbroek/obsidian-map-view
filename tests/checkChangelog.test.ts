import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
    parseCliArgs,
    requiresChangelogUpdate,
    validateChangelog,
} from '../scripts/check-changelog';

const tempDirs: string[] = [];

function makeTempRepo(files: Record<string, string>): string {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mv-changelog-check-'));
    tempDirs.push(dir);
    for (const [name, content] of Object.entries(files)) {
        fs.writeFileSync(path.join(dir, name), content, 'utf8');
    }
    return dir;
}

afterEach(() => {
    while (tempDirs.length > 0) {
        const dir = tempDirs.pop();
        if (dir) {
            fs.rmSync(dir, { recursive: true, force: true });
        }
    }
});

describe('check-changelog script', () => {
    it('passes for the real repository root', () => {
        const repoRoot = path.resolve(import.meta.dirname, '..');
        const result = validateChangelog(repoRoot);
        expect(result.ok).toBe(true);
        expect(result.errors).toEqual([]);
        expect(result.manifestVersion).toBe(result.packageVersion);
        expect(result.bulletCount).toBeGreaterThan(0);
    });

    it('accepts an optional ## Unreleased section strictly above the current version', () => {
        const dir = makeTempRepo({
            'manifest.json': JSON.stringify({ version: '7.2.0' }),
            'package.json': JSON.stringify({ version: '7.2.0' }),
            'CHANGELOG.md': [
                '# Changelog',
                '',
                '## Unreleased',
                '',
                '- Work in progress.',
                '',
                '## 7.2.0 — 2026-12-20',
                '',
                '- Added layer stacks.',
                '',
                '## 7.1.0 — 2026-12-15',
                '',
                '- Added emoji pins.',
            ].join('\n'),
        });
        const result = validateChangelog(dir);
        expect(result.ok).toBe(true);
        expect(result.bulletCount).toBe(1);
    });

    it('fails when manifest.json and package.json versions diverge or have whitespace', () => {
        const dir = makeTempRepo({
            'manifest.json': JSON.stringify({ version: '7.2.0' }),
            'package.json': JSON.stringify({ version: '7.1.0' }),
            'CHANGELOG.md': '# Changelog\n\n## 7.2.0\n\n- Added feature.\n',
        });
        expect(
            validateChangelog(dir).errors.some((e) =>
                e.includes('Version mismatch'),
            ),
        ).toBe(true);

        const wsDir = makeTempRepo({
            'manifest.json': JSON.stringify({ version: ' 7.2.0 ' }),
            'package.json': JSON.stringify({ version: '7.2.0' }),
            'CHANGELOG.md': '# Changelog\n\n## 7.2.0\n\n- Added feature.\n',
        });
        expect(validateChangelog(wsDir).ok).toBe(false);
    });

    it('fails when CHANGELOG.md is missing the active version heading', () => {
        const dir = makeTempRepo({
            'manifest.json': JSON.stringify({ version: '7.2.0' }),
            'package.json': JSON.stringify({ version: '7.2.0' }),
            'CHANGELOG.md': '# Changelog\n\n## 7.1.0\n\n- Old entry.\n',
        });
        const result = validateChangelog(dir);
        expect(result.ok).toBe(false);
        expect(
            result.errors.some((e) => e.includes('missing a "## 7.2.0"')),
        ).toBe(true);
    });

    it('fails when the active version section has no non-empty bullets or only fenced bullets', () => {
        const dir = makeTempRepo({
            'manifest.json': JSON.stringify({ version: '7.2.0' }),
            'package.json': JSON.stringify({ version: '7.2.0' }),
            'CHANGELOG.md': [
                '# Changelog',
                '',
                '## 7.2.0 — 2026-12-20',
                '',
                '-   ',
                '```md',
                '- Not a real changelog bullet',
                '```fake-close-with-info',
                '## 9.9.9',
                '```',
                '',
                '~~~text',
                '- Also fenced with tildes',
                '~~~',
                '',
                '## 7.1.0',
                '',
                '- Old entry.',
            ].join('\n'),
        });
        const result = validateChangelog(dir);
        expect(result.ok).toBe(false);
        expect(
            result.errors.some((e) =>
                e.includes('at least one non-empty bullet entry'),
            ),
        ).toBe(true);

        const inlineCodeAtBol = makeTempRepo({
            'manifest.json': JSON.stringify({ version: '7.2.0' }),
            'package.json': JSON.stringify({ version: '7.2.0' }),
            'CHANGELOG.md': [
                '# Changelog',
                '',
                '```mapview``` inline triple-backtick code span at line start.',
                '',
                '## [v7.2.0] — 2026-12-20',
                '',
                '- Real bullet after inline code span.',
            ].join('\n'),
        });
        expect(validateChangelog(inlineCodeAtBol).ok).toBe(true);
    });

    it('fails when active version is not top released, or duplicate / misplaced Unreleased headings exist', () => {
        const outOfOrder = makeTempRepo({
            'manifest.json': JSON.stringify({ version: '7.1.0' }),
            'package.json': JSON.stringify({ version: '7.1.0' }),
            'CHANGELOG.md':
                '# Changelog\n\n## 7.2.0\n\n- Future entry.\n\n## 7.1.0\n\n- Current entry.\n',
        });
        expect(
            validateChangelog(outOfOrder).errors.some((e) =>
                e.includes('top released heading'),
            ),
        ).toBe(true);

        const dupVersion = makeTempRepo({
            'manifest.json': JSON.stringify({ version: '7.1.0' }),
            'package.json': JSON.stringify({ version: '7.1.0' }),
            'CHANGELOG.md':
                '# Changelog\n\n## 7.1.0\n\n- First.\n\n## 7.1.0\n\n- Duplicate.\n',
        });
        expect(
            validateChangelog(dupVersion).errors.some((e) =>
                e.includes('duplicate "## 7.1.0"'),
            ),
        ).toBe(true);

        const misplacedUnreleased = makeTempRepo({
            'manifest.json': JSON.stringify({ version: '7.1.0' }),
            'package.json': JSON.stringify({ version: '7.1.0' }),
            'CHANGELOG.md':
                '# Changelog\n\n## 7.1.0\n\n- Current.\n\n## Unreleased\n\n- Wrong spot.\n',
        });
        expect(
            validateChangelog(misplacedUnreleased).errors.some((e) =>
                e.includes('must appear above all released version headings'),
            ),
        ).toBe(true);
    });

    it('enforces PR diff check for src/, styles.css, manifest.json, package.json & Windows paths', () => {
        const dir = makeTempRepo({
            'manifest.json': JSON.stringify({ version: '7.1.0' }),
            'package.json': JSON.stringify({ version: '7.1.0' }),
            'CHANGELOG.md': '# Changelog\n\n## 7.1.0\n\n- Current entry.\n',
        });
        expect(requiresChangelogUpdate('src\\icons\\emojiPins.ts')).toBe(true);
        expect(requiresChangelogUpdate('./styles.css')).toBe(true);
        expect(requiresChangelogUpdate('package.json')).toBe(true);
        expect(requiresChangelogUpdate('README.md')).toBe(false);

        for (const trigger of [
            'src\\markerIcons.ts',
            'styles.css',
            'package.json',
            'manifest.json',
        ]) {
            const fail = validateChangelog(dir, {
                changedFiles: [trigger, 'tests/markerIcons.test.ts'],
            });
            expect(fail.ok).toBe(false);
            expect(
                fail.errors.some((e) =>
                    e.includes('without updating CHANGELOG.md'),
                ),
            ).toBe(true);
        }

        expect(
            validateChangelog(dir, {
                changedFiles: ['src\\markerIcons.ts', '.\\CHANGELOG.md'],
            }).ok,
        ).toBe(true);
        expect(
            validateChangelog(dir, {
                changedFiles: ['README.md', 'CONTRIBUTING.md', 'docs/index.md'],
            }).ok,
        ).toBe(true);
    });

    it('strictly validates CLI arguments and rejects option injection or unknown flags', () => {
        expect(parseCliArgs([])).toEqual({
            baseRef: null,
            skipDiffCheck: false,
        });
        expect(parseCliArgs(['--base-ref', 'origin/master'])).toEqual({
            baseRef: 'origin/master',
            skipDiffCheck: false,
        });
        expect(
            parseCliArgs(['--base-ref=origin/master', '--skip-diff-check']),
        ).toEqual({
            baseRef: 'origin/master',
            skipDiffCheck: true,
        });

        expect(() => parseCliArgs(['--base-ref'])).toThrow(
            /requires a non-empty/,
        );
        expect(() => parseCliArgs(['--base-ref='])).toThrow(
            /requires a non-empty/,
        );
        expect(() => parseCliArgs(['--base-ref', '--skip-diff-check'])).toThrow(
            /must not start with "-"/,
        );
        expect(() => parseCliArgs(['--base-ref', '--src-prefix=foo'])).toThrow(
            /must not start with "-"/,
        );
        expect(() => parseCliArgs(['--skip-diff'])).toThrow(/Unknown argument/);
    });
});
