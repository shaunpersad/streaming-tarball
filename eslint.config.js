import js from '@eslint/js';
import stylistic from '@stylistic/eslint-plugin';
import { defineConfig } from 'eslint/config';
import { createTypeScriptImportResolver } from 'eslint-import-resolver-typescript';
import { importX } from 'eslint-plugin-import-x';
import { configs as tseslintConfigs } from 'typescript-eslint';

export default defineConfig(
  { ignores: ['dist/', 'node_modules/', '.idea/', 'test/fixtures/archives.ts'] },
  js.configs.recommended,
  tseslintConfigs.recommendedTypeChecked,
  importX.flatConfigs.recommended,
  importX.flatConfigs.typescript,
  // Keeps the formatting the Airbnb config enforced before: 2-space indent, single quotes, semicolons, trailing commas.
  stylistic.configs.customize({
    indent: 2,
    quotes: 'single',
    semi: true,
    commaDangle: 'always-multiline',
    braceStyle: '1tbs',
    arrowParens: true,
  }),
  {
    languageOptions: {
      parserOptions: {
        projectService: {
          allowDefaultProject: ['eslint.config.js'],
        },
        tsconfigRootDir: import.meta.dirname,
      },
    },
    settings: {
      'import-x/resolver-next': [createTypeScriptImportResolver({ project: ['tsconfig.json', 'test/tsconfig.json'], noWarnOnMultipleProjects: true })],
    },
    rules: {
      'import-x/order': ['error', {
        alphabetize: { order: 'asc' },
        groups: ['builtin', 'external', 'internal', 'parent', 'sibling', 'index', 'object', 'type'],
      }],
      'sort-imports': ['error', {
        ignoreCase: false,
        ignoreDeclarationSort: true,
        ignoreMemberSort: false,
        memberSyntaxSortOrder: ['none', 'all', 'multiple', 'single'],
        allowSeparatedGroups: false,
      }],
      // Type literals in this code base separate members with commas, as the Airbnb config did.
      '@stylistic/member-delimiter-style': ['error', {
        multiline: { delimiter: 'comma', requireLast: true },
        singleline: { delimiter: 'comma', requireLast: false },
      }],
      '@stylistic/list-style': 'off',
      '@stylistic/quotes': ['error', 'single', { avoidEscape: true }],
      '@stylistic/max-len': 'off',
    },
  },
  {
    // Plain JavaScript files have no types, so type-aware rules do not apply.
    files: ['**/*.js', '**/*.mjs', '**/*.cjs'],
    extends: [tseslintConfigs.disableTypeChecked],
    languageOptions: {
      globals: {
        CompressionStream: 'readonly',
        ReadableStream: 'readonly',
        TextEncoder: 'readonly',
        console: 'readonly',
        process: 'readonly',
        require: 'readonly',
      },
    },
  },
  {
    // The smoke tests import the built package, which does not exist until `npm run build`.
    files: ['scripts/smoke/**'],
    rules: { 'import-x/no-unresolved': 'off' },
  },
  {
    files: ['scripts/smoke/node.cjs'],
    rules: { '@typescript-eslint/no-require-imports': 'off' },
  },
);
