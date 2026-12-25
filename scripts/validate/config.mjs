/**
 * Thresholds and budgets used by the validation gates. Change them here, in one place.
 */
export const validationConfig = {
  /** Where reports are written (git-ignored) and how many runs to keep. */
  reports: { directory: '.validation-reports', keep: 5 },

  /** Per-file coverage minimums for every file in src/ (percent). */
  coveragePerFile: { branches: 85, functions: 90, lines: 95, statements: 95 },

  /** Longest function body allowed in src (files themselves have no length limit). */
  size: { maxFunctionLines: 60 },

  /**
   * Size budgets in bytes. `*GzipBytes` measure the unminified dist output; `minified*` measure
   * what an app ships after its bundler minifies (esbuild --minify, then gzip): the whole package,
   * and an app that only imports queueAudio.
   */
  bundle: {
    cjsGzipBytes: 25 * 1024,
    esmGzipBytes: 22.5 * 1024,
    minifiedFullGzipBytes: 15.5 * 1024,
    minifiedQueueAudioOnlyGzipBytes: 10.5 * 1024
  },

  /** What the published tarball may contain. */
  packageContents: {
    allowed: [
      /^package\.json$/,
      /^README\.md$/,
      /^LICENSE$/,
      /^CHANGELOG\.md$/,
      /^MIGRATION\.md$/,
      /^dist\/(esm|cjs)\/[a-z0-9-]+\.js$/,
      /^dist\/(esm|cjs)\/package\.json$/,
      /^dist\/types\/[a-z0-9-]+\.d\.ts$/,
      // One per entry point; each re-exports dist/types (see scripts/build.mjs).
      /^dist\/esm\/(index|queue)\.d\.ts$/,
      /^queue\/package\.json$/
    ],
    maxUnpackedBytes: 500 * 1024,
    required: [
      'dist/esm/index.js',
      'dist/cjs/index.js',
      'dist/types/index.d.ts',
      'dist/types/queue.d.ts',
      'dist/esm/index.d.ts',
      'dist/esm/queue.d.ts',
      'dist/esm/package.json',
      'dist/cjs/package.json',
      'queue/package.json',
      'README.md',
      'LICENSE'
    ]
  },

  /** Test files that intentionally have no matching source file. */
  testPairing: {
    sharedTestDirectories: ['__tests__/helpers/']
  },

  /** Compiler options that must stay on. */
  requiredCompilerOptions: [
    'strict',
    'noUncheckedIndexedAccess',
    'noImplicitReturns',
    'noImplicitOverride',
    'noFallthroughCasesInSwitch',
    'noUnusedLocals',
    'noUnusedParameters',
    'isolatedModules',
    'exactOptionalPropertyTypes',
    'noPropertyAccessFromIndexSignature',
    'verbatimModuleSyntax',
    'isolatedDeclarations',
    'noUncheckedSideEffectImports'
  ],

  /**
   * Rules from typescript-eslint's strictTypeChecked and stylisticTypeChecked presets that may be
   * switched off, and why. Any other preset rule that is off (or a warning) fails lint-strictness.
   */
  allowedOffLintRules: {
    '@typescript-eslint/consistent-generic-constructors':
      'configured, not off: isolatedDeclarations needs the type on the declaration',
    '@typescript-eslint/no-confusing-void-expression':
      'readability: `() => doThing()` shorthands are clearer than braces',
    '@typescript-eslint/no-inferrable-types': 'house style: explicit types on declarations',
    '@typescript-eslint/non-nullable-type-assertion-style':
      'conflicts with no-non-null-assertion (it rewrites casts into `!`)',
    '@typescript-eslint/require-await': 'public methods are async for a stable API'
  },

  /** Rules beyond the presets that must stay errors in src (lint-strictness checks them too). */
  requiredLintRules: [
    'no-else-return',
    'perfectionist/sort-objects',
    '@typescript-eslint/strict-boolean-expressions'
  ],

  /** Like allowedOffLintRules, but only in tests. */
  allowedOffLintRulesInTests: {
    '@typescript-eslint/unbound-method':
      'expect(object.method).toHaveBeenCalled() is the Jest idiom; it never calls the method'
  },

  /** Compiler options that must stay off (so unreachable code and stray labels are errors). */
  forbiddenCompilerOptions: ['allowUnreachableCode', 'allowUnusedLabels'],

  /** Paths that must be git-ignored and never committed. */
  ignoredPaths: ['node_modules', 'dist', 'coverage', '.validation-reports'],

  /** Largest file allowed in git (bytes). */
  maxTrackedFileBytes: 500 * 1024
};
