import js from '@eslint/js';
import perfectionist from 'eslint-plugin-perfectionist';
import tseslint from 'typescript-eslint';

// Shared style and correctness rules for TypeScript files
const commonRules = {
  'max-len': ['error', { code: 100, ignoreComments: true, ignoreStrings: true, ignoreUrls: true }],
  'comma-dangle': ['error', 'never'],
  eqeqeq: ['error', 'always'],
  // Return early instead of `else` after a branch that returns (auto-fixable).
  'no-else-return': ['error', { allowElseIf: false }],
  'no-var': 'error',
  'prefer-const': 'error',
  // Object keys in natural order. Unlike the built-in sort-keys, this rule can fix itself
  // (eslint --fix), and it keeps keys that depend on earlier ones after them.
  'perfectionist/sort-objects': ['error', { ignoreCase: false, order: 'asc', type: 'natural' }],
  '@typescript-eslint/explicit-function-return-type': ['error', { allowExpressions: true }],
  '@typescript-eslint/no-unused-vars': ['error', { argsIgnorePattern: '^_' }],
  '@typescript-eslint/prefer-nullish-coalescing': [
    'error',
    { ignorePrimitives: { boolean: true, number: true, string: true } }
  ],
  '@typescript-eslint/prefer-optional-chain': 'error',
  '@typescript-eslint/consistent-type-definitions': ['error', 'interface'],
  '@typescript-eslint/ban-ts-comment': 'error',
  '@typescript-eslint/no-unnecessary-type-assertion': 'error',
  '@typescript-eslint/no-floating-promises': 'error',
  '@typescript-eslint/await-thenable': 'error',
  // Type-aware rules that catch real bugs
  '@typescript-eslint/no-misused-promises': 'error',
  '@typescript-eslint/only-throw-error': 'error',
  '@typescript-eslint/prefer-promise-reject-errors': 'error',
  '@typescript-eslint/restrict-template-expressions': ['error', { allowNumber: true }],
  '@typescript-eslint/return-await': ['error', 'in-try-catch'],
  '@typescript-eslint/switch-exhaustiveness-check': 'error',
  '@typescript-eslint/use-unknown-in-catch-callback-variable': 'error',
  '@typescript-eslint/no-unnecessary-condition': 'error',
  '@typescript-eslint/prefer-readonly': 'error',
  // A catch block must handle the error or explain (in a comment) why it is ignored
  'no-empty': ['error', { allowEmptyCatch: false }],
  'no-fallthrough': 'error',
  'no-unreachable': 'error',
  // Truthiness checks only on booleans and objects: `if (count)` and `if (name)` hide the 0 and
  // '' cases, a classic source of one-off bugs.
  '@typescript-eslint/strict-boolean-expressions': [
    'error',
    { allowNullableObject: true, allowNumber: false, allowString: false }
  ],
  // Turned off on purpose (readability): explicit types are house style, `() => doThing()`
  // shorthands are clearer than braces, and public methods are async for a stable API.
  '@typescript-eslint/no-inferrable-types': 'off',
  '@typescript-eslint/no-confusing-void-expression': 'off',
  '@typescript-eslint/require-await': 'off',
  // Conflicts with no-non-null-assertion (it rewrites `as T` casts into the `!` that rule bans).
  '@typescript-eslint/non-nullable-type-assertion-style': 'off',
  // isolatedDeclarations needs the type on the declaration, not on the constructor.
  '@typescript-eslint/consistent-generic-constructors': ['error', 'type-annotation']
};

export default [
  js.configs.recommended,
  { plugins: { perfectionist } },
  // The strictest typescript-eslint presets, applied to TypeScript files only (below).
  ...[...tseslint.configs.strictTypeChecked, ...tseslint.configs.stylisticTypeChecked].map(
    (config) => ({ ...config, files: ['src/**/*.ts', '__tests__/**/*.ts'] })
  ),
  {
    files: ['src/**/*.ts'],
    languageOptions: {
      parserOptions: { project: './tsconfig.json', tsconfigRootDir: import.meta.dirname }
    },
    rules: {
      ...commonRules,
      complexity: ['error', 15],
      'max-depth': ['error', 3],
      'max-params': ['error', 5],
      'no-console': 'error',
      '@typescript-eslint/no-explicit-any': 'error'
    }
  },
  {
    // The default console logger is the one deliberate console use in the library.
    files: ['src/config.ts'],
    rules: { 'no-console': 'off' }
  },
  {
    files: ['__tests__/**/*.ts'],
    languageOptions: {
      parserOptions: { project: './tsconfig.test.json', tsconfigRootDir: import.meta.dirname }
    },
    rules: {
      ...commonRules,
      'perfectionist/sort-objects': 'off',
      '@typescript-eslint/explicit-function-return-type': 'off',
      // expect(object.method).toHaveBeenCalled() is the Jest idiom; it never calls the method.
      '@typescript-eslint/unbound-method': 'off'
    }
  },
  {
    files: ['scripts/**/*.mjs', '*.mjs', '*.js'],
    languageOptions: {
      globals: {
        console: 'readonly',
        module: 'writable',
        process: 'readonly',
        require: 'readonly',
        URL: 'readonly',
        Buffer: 'readonly',
        clearTimeout: 'readonly',
        setTimeout: 'readonly',
        __dirname: 'readonly'
      },
      sourceType: 'module'
    },
    rules: {
      eqeqeq: ['error', 'always'],
      'no-console': 'off',
      'prefer-const': 'error'
    }
  },
  {
    // Jest config files are CommonJS.
    files: ['jest.config.js', 'jest.dist.config.js'],
    languageOptions: { sourceType: 'commonjs' },
    rules: { '@typescript-eslint/no-require-imports': 'off' }
  },
  {
    ignores: ['dist/', 'node_modules/', 'coverage/', '.validation-reports/']
  }
];
