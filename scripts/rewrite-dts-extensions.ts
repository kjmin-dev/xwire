import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const DIST_DIR = path.join(ROOT_DIR, 'dist');

const DTS_EXT_RE = /\.d\.[mc]?ts$/;
const RELATIVE_TS_SPECIFIER_RE =
  /((?:\b(?:from|import)\s+|\bimport\s*\(\s*))(['"])(\.\.?\/[^'"]+?)(?<!\.d)\.(m|c)?tsx?\2/g;

function collectDeclarationFiles(dir: string, out: string[]): void {
  const entries = fs.readdirSync(dir, { withFileTypes: true });
  for (const entry of entries) {
    const fullPath = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      collectDeclarationFiles(fullPath, out);
    } else if (entry.isFile() && DTS_EXT_RE.test(entry.name)) {
      out.push(fullPath);
    }
  }
}

function rewriteDeclarationSpecifiers(content: string): string {
  return content.replace(
    RELATIVE_TS_SPECIFIER_RE,
    (_match, prefix: string, quote: string, basePath: string, modKind: string | undefined) => {
      const jsExt = modKind === 'm' ? '.mjs' : modKind === 'c' ? '.cjs' : '.js';
      return `${prefix}${quote}${basePath}${jsExt}${quote}`;
    },
  );
}

function main(): void {
  if (!fs.existsSync(DIST_DIR)) {
    throw new Error(`dist directory not found at ${DIST_DIR}`);
  }

  const dtsFiles: string[] = [];
  collectDeclarationFiles(DIST_DIR, dtsFiles);

  let rewrittenCount = 0;
  for (const filePath of dtsFiles) {
    const original = fs.readFileSync(filePath, 'utf8');
    const updated = rewriteDeclarationSpecifiers(original);
    if (updated !== original) {
      fs.writeFileSync(filePath, updated, 'utf8');
      rewrittenCount++;
    }
  }

  console.log(
    `Rewrote relative .ts specifiers in ${rewrittenCount}/${dtsFiles.length} declaration files under dist/.`,
  );
}

main();
