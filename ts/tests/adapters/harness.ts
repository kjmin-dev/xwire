import { execFileSync } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import type { AtomNode, Link } from '../../packages/core/src/core/internal.ts';

const ADAPTERS_DIR = path.dirname(fileURLToPath(import.meta.url));
const IS_BUN = typeof (globalThis as { Bun?: unknown }).Bun !== 'undefined';

/** Number of live subscriber links on a core node (0 means fully unwatched). */
export function subLinkCount(node: unknown): number {
  let n = 0;
  for (let l: Link | undefined = (node as AtomNode<unknown>)._subs; l; l = l.b) n++;
  return n;
}

/**
 * Runs a client-side adapter script in a child process on the current runtime (Node or Bun).
 * UI frameworks select their browser builds through package export conditions, which are fixed
 * per process, so client suites cannot share a process with the server-rendering suites. The DOM
 * shim is preloaded so frameworks never evaluate before `document` exists.
 */
export function runClientScript(
  file: string,
  conditions: readonly string[] = [],
  env: Readonly<Record<string, string>> = {},
): void {
  const domModule = path.join(ADAPTERS_DIR, 'dom.ts');
  const args = [
    ...conditions.map((c) => `--conditions=${c}`),
    ...(IS_BUN ? ['--preload', domModule] : ['--import', pathToFileURL(domModule).href]),
    path.join(ADAPTERS_DIR, file),
  ];
  try {
    execFileSync(process.execPath, args, {
      stdio: 'pipe',
      encoding: 'utf8',
      env: { ...process.env, ...env },
    });
  } catch (err) {
    const e = err as { stdout?: string; stderr?: string; message?: string };
    throw new Error(
      `Client adapter script ${file} failed:\n${e.stdout ?? ''}${e.stderr ?? ''}${e.message ?? ''}`,
      { cause: err },
    );
  }
}

/** Collects `console.warn` / `console.error` output so suites can assert on framework diagnostics. */
export function captureDiagnostics(): { readonly messages: string[]; restore(): void } {
  const messages: string[] = [];
  const { warn, error } = console;
  const record = (...args: unknown[]): void => {
    messages.push(args.map(String).join(' '));
  };
  console.warn = record;
  console.error = record;
  return {
    messages,
    restore(): void {
      console.warn = warn;
      console.error = error;
    },
  };
}
