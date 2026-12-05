import {
  AtomNode,
  ComputedNode,
  ScopeImpl,
  defaultScope,
  emitAtom,
  flushScope,
  isDepNode,
  linkDep,
  linkSub,
  propagate,
  runUntracked,
  unlinkSub,
  type AtomExtSlot,
  type DepNode,
  type DraftInterceptor,
  type EffectNode,
  type Link,
  type ScopeInstrumentation,
  type SubNode,
} from './scope.ts';
import type { ReactiveScope, WritableSignal } from './types.ts';

export {
  AtomNode,
  ComputedNode,
  ScopeImpl,
  defaultScope,
  emitAtom,
  flushScope,
  isDepNode,
  linkDep,
  linkSub,
  propagate,
  runUntracked,
  unlinkSub,
  type AtomExtSlot,
  type DepNode,
  type DraftInterceptor,
  type EffectNode,
  type Link,
  type ScopeInstrumentation,
  type SubNode,
};

export interface LayerIntentRecord<T = any> {
  readonly layer: { readonly _seq: number };
  readonly updater: (prev: T) => T;
}

export interface LiftedWritableSignal<T> extends WritableSignal<T> {
  _lift?(
    updater: (prev: T) => T,
  ): { atom: AtomNode<any>; updater: (prevRoot: any) => any } | undefined;
}

export class SharedAtomExt<T = any> implements AtomExtSlot<T> {
  declare baseVal: T;
  declare baseVer: number;
  declare key: string | undefined;
  declare intents: LayerIntentRecord<T>[] | undefined;
  declare onValueChange: ((atom: AtomNode<T>, nextVal: T) => void) | undefined;

  constructor(atom: AtomNode<T>) {
    this.baseVal = atom._val;
    this.baseVer = atom._version;
    this.key = undefined;
    this.intents = undefined;
    this.onValueChange = undefined;
  }

  write(atom: AtomNode<T>, next: T | ((prev: T) => T)): void {
    const prevBase = this.baseVal;
    const nextBase = typeof next === 'function' ? (next as (prev: T) => T)(prevBase) : next;
    const eq = atom._eq;
    if (eq === undefined ? Object.is(prevBase, nextBase) : eq(prevBase, nextBase)) return;
    const prevVer = this.baseVer;
    this.baseVal = nextBase;
    this.baseVer = prevVer + 1;
    atom._scope._inst?.onWrite?.(atom, prevBase, nextBase, prevVer);
    if (this.intents === undefined || this.intents.length === 0) {
      applyAtomEffectiveValue(atom, nextBase);
      return;
    }
    recomputeAtomEffectiveValue(atom, this);
  }
}

export function ensureAtomExt<T>(atom: AtomNode<T>): SharedAtomExt<T> {
  let ext = atom._ext as SharedAtomExt<T> | undefined;
  if (ext === undefined) {
    ext = new SharedAtomExt<T>(atom);
    atom._ext = ext;
  }
  return ext;
}

export function getCommittedValue<T>(atom: AtomNode<T>): T {
  return atom._ext !== undefined ? atom._ext.baseVal : atom._val;
}

export function getCommittedVersion(atom: AtomNode<any>): number {
  return atom._ext !== undefined ? atom._ext.baseVer : atom._version;
}

export function applyAtomEffectiveValue<T>(atom: AtomNode<T>, nextEff: T): void {
  const prevEff = atom._val;
  const eq = atom._eq;
  if (eq === undefined ? Object.is(prevEff, nextEff) : eq(prevEff, nextEff)) return;
  const ext = atom._ext;
  if (ext !== undefined && ext.onValueChange !== undefined) {
    ext.onValueChange(atom, nextEff);
  }
  emitAtom(atom, nextEff);
}

export function recomputeAtomEffectiveValue<T>(atom: AtomNode<T>, ext: SharedAtomExt<T>): void {
  let val = ext.baseVal;
  const intents = ext.intents;
  if (intents !== undefined) {
    for (let i = 0; i < intents.length; i++) {
      val = intents[i]!.updater(val);
    }
  }
  applyAtomEffectiveValue(atom, val);
}

export function writeAtomBase<T>(atom: AtomNode<T>, nextBase: T): void {
  const sc = atom._scope;
  const prevD = sc._draft;
  sc._draft = undefined;
  try {
    AtomNode.prototype.setValue.call(atom, nextBase);
  } finally {
    sc._draft = prevD;
  }
}

export function restoreAtomBase<T>(atom: AtomNode<T>, prevBase: T, prevBaseVer: number): void {
  const ext = atom._ext as SharedAtomExt<T> | undefined;
  if (ext !== undefined) {
    ext.baseVal = prevBase;
    ext.baseVer = prevBaseVer;
    recomputeAtomEffectiveValue(atom, ext);
    return;
  }
  const prevEff = atom._val;
  const eq = atom._eq;
  if (eq === undefined ? Object.is(prevEff, prevBase) : eq(prevEff, prevBase)) {
    atom._version = prevBaseVer;
    return;
  }
  atom._val = prevBase;
  atom._version = prevBaseVer;
  const subs = atom._subs;
  if (subs !== undefined) {
    const sc = atom._scope;
    propagate(atom, subs, sc);
    if (sc._batchDepth === 0 && sc._qh !== undefined) flushScope(sc);
  }
}

export function scheduleFlushHook(scope: ScopeImpl, fn: () => void): void {
  (scope._flushHooks ??= new Set()).add(fn);
  if (scope._batchDepth === 0) flushScope(scope);
}

export function registerKeyedAtom<T>(scope: ScopeImpl, key: string, atom: AtomNode<T>): void {
  const hyd = scope._hydrated;
  if (hyd !== undefined && hyd.has(key)) {
    const val = hyd.get(key) as T;
    hyd.delete(key);
    if (hyd.size === 0) scope._hydrated = undefined;
    writeAtomBase(atom, val);
  }
  (scope._keyed ??= new Map()).set(key, atom);
}

export function resolveScope(scope?: ReactiveScope): ScopeImpl {
  return (scope as ScopeImpl | undefined) ?? (defaultScope as ScopeImpl);
}

export type WriteCaptureFn = (
  atom: AtomNode<any>,
  prevBase: unknown,
  nextBase: unknown,
  prevBaseVer: number,
) => void;

interface InstMultiplexer {
  base: ScopeInstrumentation | undefined;
  captures: WriteCaptureFn[];
  proxy: ScopeInstrumentation;
}

const _instMux = /* @__PURE__ */ new WeakMap<ScopeImpl, InstMultiplexer>();

function syncScopeInst(sc: ScopeImpl, mux: InstMultiplexer): void {
  if (mux.captures.length > 0) {
    const b = mux.base;
    mux.proxy.onCompute = b?.onCompute;
    mux.proxy.onFlush = b?.onFlush;
    mux.proxy.onError = b?.onError;
    sc._inst = mux.proxy;
  } else if (mux.base !== undefined) {
    sc._inst = mux.base;
  } else {
    _instMux.delete(sc);
    sc._inst = undefined;
  }
}

function ensureInstMux(sc: ScopeImpl): InstMultiplexer {
  let mux = _instMux.get(sc);
  if (mux === undefined) {
    const m: InstMultiplexer = {
      base: sc._inst,
      captures: [],
      proxy: {
        onWrite(atom, prevBase, nextBase, prevBaseVer) {
          const cap = m.captures[m.captures.length - 1];
          if (cap !== undefined) {
            cap(atom, prevBase, nextBase, prevBaseVer);
          } else {
            m.base?.onWrite?.(atom, prevBase, nextBase, prevBaseVer);
          }
        },
        onCompute: undefined,
        onFlush: undefined,
        onError: undefined,
      },
    };
    _instMux.set(sc, m);
    mux = m;
  }
  return mux;
}

export function setBaseInstrumentation(
  sc: ScopeImpl,
  inst: ScopeInstrumentation | undefined,
): void {
  const mux = _instMux.get(sc);
  if (mux === undefined) {
    sc._inst = inst;
    return;
  }
  mux.base = inst;
  syncScopeInst(sc, mux);
}

export function pushWriteCapture(sc: ScopeImpl, capture: WriteCaptureFn): void {
  const mux = ensureInstMux(sc);
  mux.captures.push(capture);
  syncScopeInst(sc, mux);
}

export function popWriteCapture(sc: ScopeImpl, capture: WriteCaptureFn): void {
  const mux = _instMux.get(sc);
  if (mux === undefined) return;
  const idx = mux.captures.lastIndexOf(capture);
  if (idx >= 0) mux.captures.splice(idx, 1);
  syncScopeInst(sc, mux);
}

export function shouldForwardCapturedWrite(sc: ScopeImpl): boolean {
  const mux = _instMux.get(sc);
  if (mux === undefined) return sc._inst?.onWrite !== undefined;
  return mux.captures.length > 1 || mux.base?.onWrite !== undefined;
}

export function emitCapturedWrite(
  sc: ScopeImpl,
  atom: AtomNode<any>,
  prevBase: unknown,
  nextBase: unknown,
  prevBaseVer: number,
): void {
  const mux = _instMux.get(sc);
  if (mux !== undefined) {
    const outerCap = mux.captures[mux.captures.length - 1];
    if (outerCap !== undefined) {
      outerCap(atom, prevBase, nextBase, prevBaseVer);
      return;
    }
    mux.base?.onWrite?.(atom, prevBase, nextBase, prevBaseVer);
    return;
  }
  sc._inst?.onWrite?.(atom, prevBase, nextBase, prevBaseVer);
}
