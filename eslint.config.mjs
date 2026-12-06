import obsidianmd from 'eslint-plugin-obsidianmd';

export default [
    {
        ignores: [
            'dist/**',
            'node_modules/**',
            'docs/**',
            'tests/**',
            'main.js',
            'rollup.config.js',
            'vitest.config.ts',
            'eslint.config.mjs',
        ],
    },
    ...obsidianmd.configs.recommended,
    {
        files: ['src/**/*.ts'],
        languageOptions: {
            parserOptions: {
                projectService: true,
                tsconfigRootDir: import.meta.dirname,
            },
        },
        rules: {
            'no-console': 'off',
            '@typescript-eslint/no-unused-vars': 'off',
            'obsidianmd/no-static-styles-assignment': 'warn',
            'obsidianmd/prefer-file-manager-trash-file': 'warn',
        },
    },
];
