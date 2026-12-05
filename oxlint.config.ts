import { defineConfig } from 'oxlint';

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
  ignorePatterns: ['dist/**', 'coverage/**', 'bench/**'],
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
      files: ['src/core/**/*.ts'],
      rules: {
        // Core reactive graph uses bitflags for monomorphic state packing
        'no-bitwise': 'off',
      },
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
