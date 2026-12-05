import type { StatePatch } from '../index.ts';

export type PatchListener = (patches: readonly StatePatch[]) => void;
export type ErrorReporter = (error: unknown) => void;

export function report(onError: ErrorReporter | undefined, error: unknown): void {
  if (onError) onError(error);
  else console.error(error);
}

export function decodePatches(input: unknown): StatePatch[] {
  if (!Array.isArray(input)) throw new TypeError('Expected a StatePatch array');
  for (const value of input as unknown[]) {
    if (
      !value ||
      typeof value !== 'object' ||
      !('key' in value) ||
      typeof value.key !== 'string' ||
      !value.key ||
      !('txId' in value) ||
      typeof value.txId !== 'string' ||
      !value.txId ||
      !('origin' in value) ||
      (value.origin !== 'local' && value.origin !== 'remote') ||
      !Object.hasOwn(value, 'value')
    )
      throw new TypeError('Invalid StatePatch');
  }
  return input as StatePatch[];
}

export { encode } from '../wire.ts';
