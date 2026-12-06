import { defineProp, resolveDepNode, resolveScope, runBatch } from '../core/internal.ts';
import type { ObjectStore } from './object.ts';

export interface ReconcileOptions {
  readonly key?: string;
}

const hasOwn = Object.hasOwn;

function isPlainObject(v: unknown): v is Record<string, unknown> {
  if (typeof v !== 'object' || v === null) return false;
  const proto = Object.getPrototypeOf(v);
  return proto === Object.prototype || proto === null;
}

function reconcileValue(prev: unknown, next: unknown, keyName: string | undefined): unknown {
  if (Object.is(prev, next)) return prev;
  if (Array.isArray(prev) && Array.isArray(next)) {
    return reconcileArray(prev, next, keyName);
  }
  if (isPlainObject(prev) && isPlainObject(next)) {
    return reconcileObject(prev, next, keyName);
  }
  return next;
}

function reconcileObject(
  prev: Record<string, unknown>,
  next: Record<string, unknown>,
  keyName: string | undefined,
): Record<string, unknown> {
  const prevKeys = Object.keys(prev);
  const nextKeys = Object.keys(next);
  let changed = prevKeys.length !== nextKeys.length;
  const out: Record<string, unknown> = {};

  for (let i = 0; i < nextKeys.length; i++) {
    const k = nextKeys[i]!;
    const nv = next[k];
    if (hasOwn(prev, k)) {
      const pv = prev[k];
      const rv = reconcileValue(pv, nv, keyName);
      if (!Object.is(pv, rv)) changed = true;
      defineProp(out, k, rv);
    } else {
      changed = true;
      defineProp(out, k, nv);
    }
  }

  return changed ? out : prev;
}

function reconcileArray(
  prev: readonly unknown[],
  next: readonly unknown[],
  keyName: string | undefined,
): readonly unknown[] {
  let prevByKey: Map<unknown, unknown> | undefined;
  if (keyName !== undefined) {
    for (let i = 0; i < prev.length; i++) {
      const item = prev[i];
      if (isPlainObject(item) && hasOwn(item, keyName)) {
        (prevByKey ??= new Map()).set(item[keyName], item);
      }
    }
  }

  let changed = prev.length !== next.length;
  const out: unknown[] = [];

  for (let i = 0; i < next.length; i++) {
    const nextItem = next[i];
    let prevItem: unknown;
    let hasPrev = false;

    if (prevByKey !== undefined && isPlainObject(nextItem) && hasOwn(nextItem, keyName!)) {
      const id = nextItem[keyName!];
      if (prevByKey.has(id)) {
        prevItem = prevByKey.get(id);
        hasPrev = true;
      }
    } else if (i < prev.length) {
      prevItem = prev[i];
      hasPrev = true;
    }

    const reconciled = hasPrev ? reconcileValue(prevItem, nextItem, keyName) : nextItem;
    out[i] = reconciled;
    if (!changed && !Object.is(reconciled, prev[i])) {
      changed = true;
    }
  }

  return changed ? out : prev;
}

export function reconcile<T extends Record<string, any>>(
  target: ObjectStore<T>,
  next: T,
  options?: ReconcileOptions,
): void {
  const prev = target.peek();
  if (Object.is(prev, next)) return;

  const keyName = options?.key;
  const sc = resolveDepNode(target)?._scope ?? resolveScope();

  runBatch(sc, () => {
    const prevKeys = Object.keys(prev);
    for (let i = 0; i < prevKeys.length; i++) {
      const k = prevKeys[i]!;
      if (!hasOwn(next, k)) {
        target.deleteKey(k);
      }
    }

    const nextKeys = Object.keys(next);
    for (let i = 0; i < nextKeys.length; i++) {
      const k = nextKeys[i]!;
      const nextVal = next[k];
      if (hasOwn(prev, k)) {
        const prevVal = prev[k];
        if (Object.is(prevVal, nextVal)) continue;
        const reconciled = reconcileValue(prevVal, nextVal, keyName);
        if (!Object.is(prevVal, reconciled)) {
          target.setKey(k, reconciled as T[keyof T]);
        }
      } else {
        target.setKey(k, nextVal);
      }
    }
  });
}
