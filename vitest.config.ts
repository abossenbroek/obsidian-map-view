import { defineConfig } from 'vitest/config';
import { resolve } from 'path';
import type { Plugin } from 'vite';
import { compile as svelteCompile } from 'svelte/compiler';

// Handle .css imports in tests by returning an empty module.
function mockCssPlugin(): Plugin {
    return {
        name: 'mock-css',
        resolveId(id: string) {
            if (id.endsWith('.css')) return id;
        },
        load(id: string) {
            if (id.endsWith('.css')) return 'export default {}';
        },
    };
}

// Compile Svelte 5 .svelte components natively for Vitest jsdom suites
// (explicit vi.mock('...svelte') calls in tests continue to take precedence).
function svelteTestCompilerPlugin(): Plugin {
    return {
        name: 'svelte-test-compiler',
        transform(code: string, id: string) {
            const cleanId = id.split('?')[0];
            if (!cleanId.endsWith('.svelte')) return null;
            const compiled = svelteCompile(code, {
                filename: cleanId,
                generate: 'client',
                dev: false,
            });
            return {
                code: compiled.js.code,
                map: compiled.js.map,
            };
        },
    };
}

export default defineConfig({
    plugins: [mockCssPlugin(), svelteTestCompilerPlugin()],
    test: {
        environment: 'jsdom',
        include: ['tests/**/*.test.ts'],
        setupFiles: ['tests/setup.ts'],
    },
    resolve: {
        conditions: ['browser'],
        alias: [
            // Obsidian API — not available outside the Obsidian app
            {
                find: 'obsidian',
                replacement: resolve(__dirname, 'tests/__mocks__/obsidian.ts'),
            },
            // Resolve 'src' prefix to the src directory
            { find: 'src', replacement: resolve(__dirname, 'src') },
        ],
    },
});
