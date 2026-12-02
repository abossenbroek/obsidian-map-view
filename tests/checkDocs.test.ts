import { describe, expect, it } from 'vitest';
import { checkSourceText } from '../scripts/check-docs.mjs';

describe('check-docs AST ESDoc/JSDoc linter', () => {
    it('passes on cleanly documented module, exports, public methods, destructured params, and async void', () => {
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
 * @param options Configuration object.
 * @param options.timeout Timeout in milliseconds.
 * @returns Promise that resolves when done.
 */
export async function run({ timeout }: SampleOptions): Promise<void> {
    await Promise.resolve(timeout);
}

/** Sample service class. */
export class Service {
    /**
     * Create service.
     * @param name Service identifier.
     */
    constructor(private name: string) {}

    /**
     * Return service identifier.
     * @returns Current name.
     */
    public getName(): string {
        return this.name;
    }

    private internalHelper(x: number): number {
        return x * 2;
    }
}
`;
        expect(checkSourceText('src/sample.ts', src)).toEqual([]);
    });

    it('catches missing @module header and missing export/method JSDoc', () => {
        const src = `export function noDoc(x: number): number {
    return x;
}

export class UndocClass {
    public greet(name: string): string {
        return name;
    }
}
`;
        const rules = checkSourceText('src/bad.ts', src).map((i) => i.rule);
        expect(rules).toContain('missing-module');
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
        const rules = checkSourceText('src/params.ts', src).map((i) => i.rule);
        expect(rules).toContain('param-order');
        expect(rules).toContain('empty-param-desc');
        expect(rules).toContain('duplicate-param');
        expect(rules).toContain('unknown-param');
        expect(rules).toContain('missing-param');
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
        const rules = checkSourceText('src/returns.ts', src).map((i) => i.rule);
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
        const rules = checkSourceText('src/hygiene.ts', src).map((i) => i.rule);
        expect(rules).toContain('redundant-jsdoc-type');
        expect(rules).toContain('bare-throws');
        expect(rules).toContain('empty-link');
    });
});
