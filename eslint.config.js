import js from '@eslint/js';
import reactHooks from 'eslint-plugin-react-hooks';
import tseslint from 'typescript-eslint';

export default tseslint.config(
  {
    ignores: [
      'dist/**',
      'node_modules/**',
      'references/**',
      'standards/**',
      'backups/**',
      'plans/**',
      '.zwork/**',
      '.tmp/**',
    ],
  },
  js.configs.recommended,
  tseslint.configs.recommended,
  {
    files: ['**/*.{ts,tsx}'],
    rules: {
      // `noUncheckedIndexedAccess` is on; the code base uses `!` deliberately after a guard.
      '@typescript-eslint/no-non-null-assertion': 'off',
      '@typescript-eslint/no-unused-vars': [
        'error',
        { argsIgnorePattern: '^_', varsIgnorePattern: '^_', caughtErrorsIgnorePattern: '^_' },
      ],
      '@typescript-eslint/consistent-type-imports': [
        'error',
        { prefer: 'type-imports', fixStyle: 'inline-type-imports' },
      ],
      'no-console': 'error',
    },
  },
  // Layer boundary 1: `src/core/` is pure headless domain logic (no serialization, UI, rendering, input, or network).
  {
    files: ['src/core/**/*.ts'],
    rules: {
      'no-restricted-imports': [
        'error',
        {
          paths: [
            { name: 'ts-sc-client', message: '`ts-sc-client` is reserved strictly for `src/ostis/` (Phase 2).' },
            { name: 'react', message: '`src/core/` must remain UI/framework agnostic.' },
            { name: 'react-dom', message: '`src/core/` must remain DOM/React agnostic.' },
          ],
          patterns: [
            {
              group: [
                '**/serialization/**',
                '../serialization/**',
                './serialization/**',
                '**/rendering/**',
                '../rendering/**',
                '**/input/**',
                '../input/**',
                '**/app/**',
                '../app/**',
                '**/ostis/**',
                '../ostis/**',
                '**/ide/**',
                '../ide/**',
              ],
              message: '`src/core/` cannot import outer layers (serialization, rendering, input, app, ostis, ide).',
            },
          ],
        },
      ],
    },
  },
  // Layer boundary 2: `src/serialization/scs/` stays decoupled from GWF, rendering, input, app, and `ts-sc-client`.
  {
    files: ['src/serialization/scs/**/*.ts'],
    rules: {
      'no-restricted-imports': [
        'error',
        {
          paths: [
            { name: 'ts-sc-client', message: '`ts-sc-client` is reserved strictly for `src/ostis/` (Phase 2).' },
            { name: 'react', message: 'SCs codec cannot depend on React.' },
            { name: 'react-dom', message: 'SCs codec cannot depend on ReactDOM.' },
          ],
          patterns: [
            {
              group: [
                '**/gwf/**',
                '../gwf/**',
                '**/rendering/**',
                '**/input/**',
                '**/app/**',
                '**/ostis/**',
                '**/ide/**',
              ],
              message: '`src/serialization/scs/` cannot import GWF, rendering, input, app, ostis, or ide.',
            },
          ],
        },
      ],
    },
  },
  // Layer boundary 3: Legacy GWF type tables live exclusively inside `src/serialization/gwf/`.
  {
    files: ['src/**/*.{ts,tsx}'],
    ignores: ['src/serialization/gwf/**'],
    rules: {
      'no-restricted-imports': [
        'error',
        {
          paths: [{ name: 'ts-sc-client', message: '`ts-sc-client` is reserved strictly for `src/ostis/` (Phase 2).' }],
          patterns: [
            {
              group: ['**/gwf/types*', '**/gwf/types.*'],
              message: 'Legacy GWF type tables are isolated inside `src/serialization/gwf/`.',
            },
          ],
        },
      ],
    },
  },
  // Layer boundary 4: `rendering/`, `input/`, `app/` cannot import `ts-sc-client` or legacy `gwf/types`.
  {
    files: ['src/rendering/**/*.{ts,tsx}', 'src/input/**/*.{ts,tsx}', 'src/app/**/*.{ts,tsx}'],
    rules: {
      'no-restricted-imports': [
        'error',
        {
          paths: [{ name: 'ts-sc-client', message: '`ts-sc-client` is reserved strictly for `src/ostis/` (Phase 2).' }],
          patterns: [
            {
              group: ['**/serialization/gwf/types*', '**/gwf/types*'],
              message: 'Legacy GWF type tables cannot leak into rendering, input, or app.',
            },
          ],
        },
      ],
    },
  },
  {
    files: ['src/app/**/*.{ts,tsx}'],
    plugins: { 'react-hooks': reactHooks },
    rules: { ...reactHooks.configs['flat/recommended'].rules },
  },
  {
    files: ['tests/**/*.ts'],
    rules: {
      'no-console': 'off',
    },
  },
  {
    files: ['scripts/**/*.mjs'],
    languageOptions: {
      globals: {
        Buffer: 'readonly',
        URL: 'readonly',
        console: 'readonly',
        fetch: 'readonly',
        process: 'readonly',
      },
    },
    rules: {
      'no-console': 'off',
    },
  },
);
