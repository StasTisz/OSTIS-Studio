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
  // Layer boundary 0: `ts-sc-client` is a test-only contract oracle (`devDependencies`) and forbidden across all `src/`.
  {
    files: ['src/**/*.{ts,tsx}'],
    rules: {
      'no-restricted-imports': [
        'error',
        {
          paths: [
            {
              name: 'ts-sc-client',
              message: '`ts-sc-client` is a devDependencies test oracle only and forbidden across `src/`.',
            },
          ],
          patterns: [
            {
              group: ['ts-sc-client/*'],
              message: '`ts-sc-client` is a devDependencies test oracle only and forbidden across `src/`.',
            },
          ],
        },
      ],
    },
  },
  // Layer boundary 1: Legacy GWF type tables live exclusively inside `src/serialization/gwf/`.
  {
    files: ['src/**/*.{ts,tsx}'],
    ignores: ['src/serialization/gwf/**'],
    rules: {
      'no-restricted-imports': [
        'error',
        {
          paths: [
            {
              name: 'ts-sc-client',
              message: '`ts-sc-client` is a devDependencies test oracle only and forbidden across `src/`.',
            },
          ],
          patterns: [
            {
              group: ['ts-sc-client/*'],
              message: '`ts-sc-client` is a devDependencies test oracle only and forbidden across `src/`.',
            },
            {
              group: ['**/gwf/types*', '**/gwf/types.*', '**/serialization/gwf/types*'],
              message: 'Legacy GWF type tables are isolated inside `src/serialization/gwf/`.',
            },
          ],
        },
      ],
    },
  },
  // Layer boundary 2: `src/core/` is pure headless domain logic (no serialization, UI, rendering, input, or network).
  {
    files: ['src/core/**/*.ts'],
    rules: {
      'no-restricted-imports': [
        'error',
        {
          paths: [
            {
              name: 'ts-sc-client',
              message: '`ts-sc-client` is a devDependencies test oracle only and forbidden across `src/`.',
            },
            { name: 'react', message: '`src/core/` must remain UI/framework agnostic.' },
            { name: 'react-dom', message: '`src/core/` must remain DOM/React agnostic.' },
          ],
          patterns: [
            {
              group: ['ts-sc-client/*'],
              message: '`ts-sc-client` is a devDependencies test oracle only and forbidden across `src/`.',
            },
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
  // Layer boundary 3: `src/serialization/scs/` stays decoupled from GWF, rendering, input, app, ostis, and `ts-sc-client`.
  {
    files: ['src/serialization/scs/**/*.ts'],
    rules: {
      'no-restricted-imports': [
        'error',
        {
          paths: [
            {
              name: 'ts-sc-client',
              message: '`ts-sc-client` is a devDependencies test oracle only and forbidden across `src/`.',
            },
            { name: 'react', message: 'SCs codec cannot depend on React.' },
            { name: 'react-dom', message: 'SCs codec cannot depend on ReactDOM.' },
          ],
          patterns: [
            {
              group: ['ts-sc-client/*'],
              message: '`ts-sc-client` is a devDependencies test oracle only and forbidden across `src/`.',
            },
            {
              group: [
                '**/gwf/**',
                '../gwf/**',
                '**/text/**',
                '../text/**',
                '**/xml/**',
                '../xml/**',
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
              message: '`src/serialization/scs/` cannot import GWF/text/xml, rendering, input, app, ostis, or ide.',
            },
          ],
        },
      ],
    },
  },
  // Layer boundary 3b: `src/rendering/` and `src/input/` stay headless and decoupled from legacy GWF/XML/CP1251 and React.
  {
    files: ['src/rendering/**/*.{ts,tsx}', 'src/input/**/*.{ts,tsx}'],
    rules: {
      'no-restricted-imports': [
        'error',
        {
          paths: [
            {
              name: 'ts-sc-client',
              message: '`ts-sc-client` is a devDependencies test oracle only and forbidden across `src/`.',
            },
            { name: 'react', message: '`src/rendering/` and `src/input/` must remain DOM/React agnostic.' },
            { name: 'react-dom', message: '`src/rendering/` and `src/input/` must remain DOM/React agnostic.' },
          ],
          patterns: [
            {
              group: ['ts-sc-client/*'],
              message: '`ts-sc-client` is a devDependencies test oracle only and forbidden across `src/`.',
            },
            {
              group: [
                '**/serialization/gwf/**',
                '**/serialization/text/**',
                '**/serialization/xml/**',
                '**/gwf/**',
                '../gwf/**',
                '**/app/**',
                '../app/**',
                '**/ostis/**',
                '../ostis/**',
                '**/ide/**',
                '../ide/**',
              ],
              message: '`src/rendering/` and `src/input/` cannot import legacy GWF/XML/CP1251, app, ostis, or ide.',
            },
          ],
        },
      ],
    },
  },
  // Layer boundary 4: `src/ostis/` is pure ES2023 headless wire client — only internal relative imports and `src/core/**` allowed.
  {
    files: ['src/ostis/**/*.{ts,tsx}'],
    rules: {
      'no-restricted-imports': [
        'error',
        {
          paths: [
            {
              name: 'ts-sc-client',
              message: '`ts-sc-client` is a devDependencies test oracle only and forbidden across `src/ostis/`.',
            },
            { name: 'react', message: '`src/ostis/` must remain headless ES2023 without React.' },
            { name: 'react-dom', message: '`src/ostis/` must remain headless ES2023 without ReactDOM.' },
          ],
          patterns: [
            {
              regex: '^[^.]',
              message: '`src/ostis/` is pure headless ES2023 with zero external or Node runtime dependencies.',
            },
            {
              group: [
                '**/app/**',
                '**/app',
                '../app/**',
                './app/**',
                '**/input/**',
                '**/input',
                '../input/**',
                './input/**',
                '**/rendering/**',
                '**/rendering',
                '../rendering/**',
                './rendering/**',
                '**/serialization/**',
                '**/serialization',
                '../serialization/**',
                './serialization/**',
                '**/gwf/**',
                '../gwf/**',
                '**/ide/**',
                '**/ide',
                '../ide/**',
              ],
              message: '`src/ostis/` may only import internally within `src/ostis/` or from `src/core/**`.',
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
        AbortSignal: 'readonly',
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
