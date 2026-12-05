import { defineConfig } from 'oxlint';

// React Compiler / Hooks semantics that only hold inside React components and custom Hooks
const REACT_SEMANTIC_RULES = [
  'capitalized-calls',
  'error-boundaries',
  'exhaustive-deps',
  'exhaustive-effect-dependencies',
  'globals',
  'hooks',
  'immutability',
  'incompatible-library',
  'memo-dependencies',
  'no-deriving-state-in-effects',
  'preserve-manual-memoization',
  'purity',
  'refs',
  'set-state-in-effect',
  'set-state-in-render',
  'static-components',
  'use-memo',
  'void-use-memo',
] as const;

export default defineConfig({
  options: {
    typeAware: true,
    typeCheck: true,
    denyWarnings: true,
    reportUnusedDisableDirectives: 'error',
  },
  plugins: ['typescript', 'unicorn', 'oxc', 'import', 'react', 'promise'],
  categories: {
    correctness: 'error',
    suspicious: 'warn',
    perf: 'warn',
  },
  ignorePatterns: [
    'dist/**',
    'packages/core/dist/**',
    'packages/adapters/*/dist/**',
    'coverage/**',
    'bench/**',
  ],
  settings: {
    react: {
      version: '19',
    },
  },
  rules: {
    // Internal monomorphic engine fields intentionally use leading underscores (_val, _subs, etc.)
    'no-underscore-dangle': 'off',
    // Low-level polymorphic storage slots and explicit <any> annotations are intentional
    'typescript/no-explicit-any': 'off',
    'typescript/no-unnecessary-type-arguments': 'off',
    // Public interfaces (ReactiveScope, Atom, Computed) intentionally narrow to internal impl classes
    'typescript/no-unsafe-type-assertion': 'off',
    'typescript/no-unsafe-class-instance-assignment': 'off',
  },
  overrides: [
    {
      files: ['packages/core/src/core/**/*.ts'],
      rules: {
        // Core reactive graph uses bitflags for monomorphic state packing
        'no-bitwise': 'off',
      },
    },
    {
      // Vue, Solid and Svelte adapters share the `use*` naming convention but are not React Hooks
      files: [
        'packages/adapters/vue/src/**/*.ts',
        'packages/adapters/solid/src/**/*.ts',
        'packages/adapters/svelte/src/**/*.ts',
        'tests/vue.test.ts',
        'tests/solid.test.ts',
        'tests/svelte.test.ts',
        'tests/adapters/**/*.ts',
      ],
      rules: Object.fromEntries(REACT_SEMANTIC_RULES.map((rule) => [`react/${rule}`, 'off'])),
    },
    {
      files: ['tests/**/*.ts'],
      rules: {
        'typescript/no-non-null-assertion': 'off',
        // Sequential test runner intentionally awaits suites in order to isolate WeakRef GC gates
        'no-await-in-loop': 'off',
      },
    },
  ],
});
