import { describe, expect, it } from 'vitest';
import type { DocLintIssue } from '../scripts/check-docs.d.ts';
import { checkSourceText } from '../scripts/check-docs.mjs';

function rulesOf(issues: DocLintIssue[]): string[] {
    return issues.map((i) => i.rule);
}

describe('check-docs AST ESDoc/JSDoc linter', () => {
    it('passes on cleanly documented module, exports, public methods, destructured params, async void, #private, never, generators, and overloads', () => {
        const src = `/**
 * @module sample
 * Sample module for testing.
 */

/** Options for sample helper. */
export type SampleOptions = { timeout: number };

/**
 * Compute sum of two numbers.
 * @param a First addend.
 * @param b Second addend.
 * @returns Sum of \`a\` and \`b\`.
 */
export function add(a: number, b: number): number {
    return a + b;
}

/**
 * Run async task with options.
 * @param label Human-readable task label.
 * @param options Configuration object.
 * @param options.timeout Timeout in milliseconds.
 * @returns Promise that resolves when done.
 */
export async function run(
    label: string,
    { timeout }: SampleOptions,
): Promise<void> {
    await Promise.resolve(label + String(timeout));
}

/**
 * Parse a string or number into a number.
 * @param input Raw value.
 * @returns Parsed numeric result.
 */
export function parse(input: string): number;
export function parse(input: number): number;
export function parse(input: string | number): number {
    return Number(input);
}

/**
 * Throw unconditionally.
 * @param reason Failure reason.
 * @throws Always throws an error with the provided reason.
 */
export function fail(reason: string): never {
    throw new Error(reason);
}

/**
 * Yield sequential numbers.
 * @param max Upper bound.
 * @returns Generator yielding numbers from 0 to \`max\`.
 */
export function* countUp(max: number) {
    for (let i = 0; i < max; i++) yield i;
}

/**
 * Sum variadic numbers.
 * @param ...nums Values to sum.
 * @returns Total sum.
 */
export function sumAll(...nums: number[]): number {
    return nums.reduce((a, b) => a + b, 0);
}

/** Sample service class. */
export class Service {
    /**
     * Create service.
     * @param name Service identifier.
     */
    constructor(private name: string) {}

    /** @returns Current name. */
    public getName(): string {
        return this.name;
    }

    /**
     * Overloaded lookup method.
     * @param key Lookup key.
     * @returns Matching string.
     */
    public find(key: string): string;
    public find(key: number): string;
    public find(key: string | number): string {
        return String(key);
    }

    #privateEs2022Helper(x: number): number {
        return x * 2;
    }

    private internalHelper(x: number): number {
        return this.#privateEs2022Helper(x);
    }
}
`;
        expect(checkSourceText('src/sample.ts', src)).toEqual([]);
    });

    it('handles CRLF line endings cleanly without false positives', () => {
        const src = [
            '/**',
            ' * @module crlf',
            ' * CRLF file.',
            ' */',
            '',
            '/**',
            ' * Double a number.',
            ' * @param n Input value.',
            ' * @returns Twice `n`.',
            ' */',
            'export function dbl(n: number): number {',
            '    return n * 2;',
            '}',
        ].join('\r\n');
        expect(checkSourceText('src/crlf.ts', src)).toEqual([]);
    });

    it('ignores fenced code blocks, inline backticks, inline {@link} after @returns, mid-sentence @module prose, and hyphenated @throws prose', () => {
        const src = `/** @module examples */

/**
 * Demonstrate prose referencing \`@param {string}\`, \`@throws Error\`, and \`{@link }\`.
 * Checks whether a file has an @module tag in its header without discarding this JSDoc.
 *
 * @example
 * \`\`\`ts
 * @Component()
 * // @param fake Not a real tag
 * // @throws Error Not a real throws tag
 * \`\`\`
 *
 * @param x Input number.
 * @returns {@link Number} incremented value.
 * @throws Error-prone inputs are rejected.
 */
export function demo(x: number): number {
    return x + 1;
}

/**
 * Return \`null\` or a linkable descriptor without triggering redundant type warnings.
 * @param flag Toggle return value.
 * @returns \`null\` {@link String} or literal {bar} placeholder.
 */
export function maybeLink(flag: boolean): string | null {
    return flag ? 'ok' : null;
}
`;
        expect(checkSourceText('src/examples.ts', src)).toEqual([]);
    });

    it('prevents @module header from masking an undocumented first export', () => {
        const src = `/** @module bleed */
export type UndocumentedType = { a: number };
`;
        expect(rulesOf(checkSourceText('src/bleed.ts', src))).toContain(
            'missing-export-jsdoc',
        );
    });

    it('catches missing @module header, empty JSDoc on non-function exports, and export { local } / export default', () => {
        const src = `/** */
export type EmptyDocType = string;

function localFn(x: number): number {
    return x;
}
export { localFn };

export default (y: number): number => y;

export class UndocClass {
    public greet(name: string): string {
        return name;
    }
}
`;
        const rules = rulesOf(checkSourceText('src/bad.ts', src));
        expect(rules).toContain('missing-module');
        expect(rules).toContain('empty-jsdoc');
        expect(rules).toContain('missing-export-jsdoc');
        expect(rules).toContain('missing-method-jsdoc');
    });

    it('catches stale/unknown, missing, duplicate, out-of-order, and empty @param tags', () => {
        const src = `/** @module params */

/**
 * Example with broken params.
 * @param second Second param listed first.
 * @param first
 * @param first Duplicate param.
 * @param stale Nonexistent param.
 * @returns Result value.
 */
export function broken(first: string, second: number, third: boolean): string {
    return first + String(second) + String(third);
}
`;
        const rules = rulesOf(checkSourceText('src/params.ts', src));
        expect(rules).toContain('param-order');
        expect(rules).toContain('empty-param-desc');
        expect(rules).toContain('duplicate-param');
        expect(rules).toContain('unknown-param');
        expect(rules).toContain('missing-param');
    });

    it('independently catches named, excess, and sub-property @param issues alongside destructured params', () => {
        const src = `/** @module destructured */

/**
 * Destructured param must NOT disable checking named params, sub-properties, or excess params.
 * @param bogus Wrong name for realFirst.
 * @param opts Options object.
 * @param opts.a
 * @param extra Stale extra param.
 */
export function withDestructured(
    realFirst: string,
    { a }: { a: number },
): void {
    void realFirst;
    void a;
}
`;
        const issues = checkSourceText('src/destructured.ts', src);
        const rules = rulesOf(issues);
        expect(rules).toContain('unknown-param');
        expect(rules).toContain('missing-param');
        expect(rules).toContain('empty-param-desc');
        expect(
            issues.some(
                (i) =>
                    i.rule === 'unknown-param' && i.message.includes('extra'),
            ),
        ).toBe(true);
    });

    it('does not let a documented static method overload suppress missing-method-jsdoc on an instance method', () => {
        const src = `/** @module overloads */

/** Class with colliding static and instance method names. */
export class Service {
    /**
     * Static overload.
     * @param x Input string.
     */
    public static foo(x: string): void;
    public static foo(x: string | number): void {
        void x;
    }

    public foo(x: number): void {
        void x;
    }
}
`;
        const issues = checkSourceText('src/overloads.ts', src);
        expect(rulesOf(issues)).toEqual(['missing-method-jsdoc']);
    });

    it('catches missing @returns on non-void and extraneous @returns on sync void', () => {
        const src = `/** @module returns */

/**
 * Returns a value but omits @returns.
 * @param x Input number.
 */
export function forgotReturns(x: number): number {
    return x + 1;
}

/**
 * Sync void function with bogus @returns.
 * @param x Input number.
 * @returns Nothing at all.
 */
export function syncVoid(x: number): void {
    void x;
}
`;
        const rules = rulesOf(checkSourceText('src/returns.ts', src));
        expect(rules).toContain('missing-returns');
        expect(rules).toContain('sync-void-returns');
    });

    it('catches redundant {Type} braces, bare @throws Error, and empty {@link}', () => {
        const src = `/** @module hygiene */

/**
 * Bad tag hygiene {@link }.
 * @param {string} name Redundant type brace.
 * @returns {string} Redundant return type brace.
 * @throws Error When name is empty.
 */
export function badTags(name: string): string {
    if (!name) throw new Error('empty');
    return name;
}
`;
        const rules = rulesOf(checkSourceText('src/hygiene.ts', src));
        expect(rules).toContain('redundant-jsdoc-type');
        expect(rules).toContain('bare-throws');
        expect(rules).toContain('empty-link');
    });
});
