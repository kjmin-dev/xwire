import { defineConfig } from 'oxfmt';

export default defineConfig({
  printWidth: 100,
  tabWidth: 2,
  useTabs: false,
  semi: true,
  singleQuote: true,
  trailingComma: 'all',
  endOfLine: 'lf',
  ignorePatterns: [
    'dist/**',
    'packages/core/dist/**',
    'packages/adapters/*/dist/**',
    'coverage/**',
    'bench/**',
    'package-lock.json',
    'packages/core/README.md',
    'packages/adapters/*/README.md',
  ],
});
