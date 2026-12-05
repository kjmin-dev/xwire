import fs from 'node:fs';
import path from 'node:path';
import { WORKSPACE_PACKAGES } from './packages.ts';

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

function rewriteDeclarationSpecifiers(content: string): { updated: string; replacements: number } {
  let replacements = 0;
  const updated = content.replace(
    RELATIVE_TS_SPECIFIER_RE,
    (_match, prefix: string, quote: string, basePath: string, modKind: string | undefined) => {
      replacements++;
      const jsExt = modKind === 'm' ? '.mjs' : modKind === 'c' ? '.cjs' : '.js';
      return `${prefix}${quote}${basePath}${jsExt}${quote}`;
    },
  );
  return { updated, replacements };
}

function main(): void {
  const checkOnly = process.argv.includes('--check');

  const dtsFiles: string[] = [];
  for (const pkg of WORKSPACE_PACKAGES) {
    if (!fs.existsSync(pkg.distDir)) {
      throw new Error(`dist directory not found for ${pkg.name} at ${pkg.distDir}`);
    }
    collectDeclarationFiles(pkg.distDir, dtsFiles);
  }

  let rewrittenCount = 0;
  let totalReplacements = 0;
  for (const filePath of dtsFiles) {
    const original = fs.readFileSync(filePath, 'utf8');
    const { updated, replacements } = rewriteDeclarationSpecifiers(original);
    if (replacements > 0) {
      if (!checkOnly) {
        fs.writeFileSync(filePath, updated, 'utf8');
      }
      rewrittenCount++;
      totalReplacements += replacements;
    }
  }

  if (checkOnly) {
    if (rewrittenCount > 0) {
      console.error(
        `Found ${totalReplacements} raw relative .ts specifier(s) in ${rewrittenCount}/${dtsFiles.length} declaration files under ts/packages/**/dist/.`,
      );
      process.exit(1);
    }
    console.log(
      `Verified 0 raw relative .ts specifiers across ${dtsFiles.length} declaration files under ts/packages/**/dist/.`,
    );
    return;
  }

  if (rewrittenCount === 0) {
    console.log(
      `0/${dtsFiles.length} declaration files under ts/packages/**/dist/ needed .ts specifier rewriting (compiler emitted .js specifiers natively; verify retirement of ts/scripts/rewrite-dts-extensions.ts).`,
    );
    return;
  }

  console.log(
    `Rewrote ${totalReplacements} relative .ts specifier(s) in ${rewrittenCount}/${dtsFiles.length} declaration files under ts/packages/**/dist/.`,
  );
}

main();
