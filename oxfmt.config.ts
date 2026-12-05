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
    'coverage/**',
    'bench/**',
    'package-lock.json',
    'docs/**',
    'README.md',
  ],
});
