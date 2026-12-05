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
  registerScopeCleanup,
  resolveDepNode,
  runUntracked,
  unlinkSub,
  type AtomExtSlot,
  type DepNode,
  type DraftInterceptor,
  type DraftStoreTarget,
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
  registerScopeCleanup,
  resolveDepNode,
  runUntracked,
  unlinkSub,
  type AtomExtSlot,
  type DepNode,
  type DraftInterceptor,
  type DraftStoreTarget,
  type EffectNode,
  type Link,
  type ScopeInstrumentation,
  type SubNode,
};

export interface LayerIntentRecord<T = any> {
  readonly layer: { readonly _seq: number };
  readonly updater: (prev: T) => T;
}

export interface LiftedWritableSignal<T = any> extends WritableSignal<T> {
  _lift?(
    updater: (prev: T) => T,
  ): { atom: AtomNode<any>; updater: (prevRoot: any) => any } | undefined;
  _liftField?(key: PropertyKey): AtomNode<any>;
  _rootSignal?(): WritableSignal<any>;
  _readFromRoot?(rootVal: unknown): T;
}

export function isDraftStoreTarget<T = any>(sig: unknown): sig is DraftStoreTarget<T> {
  return (
    sig != null &&
    typeof (sig as DraftStoreTarget<T>)._draftRead === 'function' &&
    (sig as DraftStoreTarget<T>)._dep instanceof AtomNode
  );
}

export interface LiftedRootSignal<T = any> extends LiftedWritableSignal<T> {
  _rootSignal(): WritableSignal<any>;
  _readFromRoot(rootVal: unknown): T;
}

export function isLiftedSignal<T = any>(sig: unknown): sig is LiftedRootSignal<T> {
  return (
    sig != null &&
    typeof (sig as LiftedWritableSignal<T>)._rootSignal === 'function' &&
    typeof (sig as LiftedWritableSignal<T>)._readFromRoot === 'function'
  );
}

export function defineProp(obj: Record<PropertyKey, any>, key: PropertyKey, val: unknown): void {
  if (key === '__proto__') {
    Object.defineProperty(obj, key, {
      value: val,
      enumerable: true,
      writable: true,
      configurable: true,
    });
  } else {
    obj[key] = val;
  }
}

export function endBatch(sc: ScopeImpl): void {
  if (
    !--sc._batchDepth &&
    (sc._qh !== undefined || (sc._flushHooks !== undefined && sc._flushHooks.size > 0))
  ) {
    flushScope(sc);
  }
}

export class SharedAtomExt<T = any> implements AtomExtSlot<T> {
  declare baseVal: T;
  declare baseVer: number;
  declare key: string | undefined;
  declare intents: LayerIntentRecord<T>[] | undefined;
  declare onValueChange: ((atom: AtomNode<T>, nextVal: T) => void) | undefined;
  declare onBaseChange: ((atom: AtomNode<T>, prevBase: T, nextBase: T) => void) | undefined;

  constructor(atom: AtomNode<T>) {
    this.baseVal = atom._val;
    this.baseVer = atom._version;
    this.key = undefined;
    this.intents = undefined;
    this.onValueChange = undefined;
    this.onBaseChange = undefined;
  }

  write(atom: AtomNode<T>, next: T | ((prev: T) => T)): void {
    const prevBase = this.baseVal;
    const nextBase = typeof next === 'function' ? (next as (prev: T) => T)(prevBase) : next;
    const eq = atom._eq;
    if (eq === undefined ? Object.is(prevBase, nextBase) : eq(prevBase, nextBase)) return;
    const prevVer = this.baseVer;
    this.baseVal = nextBase;
    this.baseVer = prevVer + 1;
    const sc = atom._scope;
    sc._inst?.onWrite?.(atom, prevBase, nextBase, prevVer);
    const onBase = this.onBaseChange;
    const sync = (): void => {
      if (this.intents === undefined || this.intents.length === 0) {
        applyAtomEffectiveValue(atom, nextBase);
      } else {
        recomputeAtomEffectiveValue(atom, this);
      }
    };
    if (onBase === undefined) {
      sync();
      return;
    }
    sc._batchDepth++;
    try {
      sync();
      onBase(atom, prevBase, nextBase);
    } finally {
      endBatch(sc);
    }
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
  if (ext === undefined || ext.onValueChange === undefined) {
    emitAtom(atom, nextEff);
    return;
  }
  atom._val = nextEff;
  atom._version++;
  const sc = atom._scope;
  ext.onValueChange(atom, nextEff);
  if (atom._subs !== undefined) propagate(atom, atom._subs, sc);
  if (sc._batchDepth === 0 && sc._qh !== undefined) flushScope(sc);
}

export function foldAtomIntents<T>(ext: SharedAtomExt<T>): T {
  let val = ext.baseVal;
  const intents = ext.intents;
  if (intents !== undefined) {
    for (let i = 0; i < intents.length; i++) {
      val = intents[i]!.updater(val);
    }
  }
  return val;
}

export function recomputeAtomEffectiveValue<T>(atom: AtomNode<T>, ext: SharedAtomExt<T>): void {
  applyAtomEffectiveValue(atom, foldAtomIntents(ext));
}

export function writeAtomBase<T>(atom: AtomNode<T>, nextBase: T): void {
  const sc = atom._scope;
  const prevD = sc._draft;
  if (prevD === undefined) {
    AtomNode.prototype.setValue.call(atom, nextBase);
    return;
  }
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

export function readSignalCommitted<T>(scope: ScopeImpl, sig: WritableSignal<T>): T {
  if (sig instanceof AtomNode) return getCommittedValue(sig);
  if (isDraftStoreTarget<T>(sig)) return sig._draftRead('committed');
  if (isLiftedSignal<T>(sig)) {
    return sig._readFromRoot(readSignalCommitted(scope, sig._rootSignal()));
  }
  return runUntracked(scope, () => sig.get());
}

function applySignalBase<T>(sig: WritableSignal<T>, val: T): void {
  if (sig instanceof AtomNode) {
    AtomNode.prototype.setValue.call(sig, val);
  } else if (isDraftStoreTarget<T>(sig)) {
    sig._draftCommit(val);
  } else if (sig.setValue !== undefined) {
    sig.setValue(val);
  } else {
    sig.set(typeof val === 'function' ? () => val : val);
  }
}

export function writeSignalBase<T>(scope: ScopeImpl, sig: WritableSignal<T>, val: T): void {
  const prevD = scope._draft;
  if (prevD === undefined) {
    applySignalBase(sig, val);
    return;
  }
  scope._draft = undefined;
  try {
    applySignalBase(sig, val);
  } finally {
    scope._draft = prevD;
  }
}

export function registerKeyedSignal<T>(
  scope: ScopeImpl,
  key: string,
  sig: WritableSignal<T>,
): void {
  const hyd = scope._hydrated;
  if (hyd !== undefined && hyd.has(key)) {
    const val = hyd.get(key) as T;
    hyd.delete(key);
    if (hyd.size === 0) scope._hydrated = undefined;
    writeSignalBase(scope, sig, val);
  }
  (scope._keyed ??= new Map()).set(key, sig);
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

export type StoreWriteCaptureFn = (
  store: DraftStoreTarget<any>,
  prevBase: unknown,
  nextBase: unknown,
) => void;

export interface WriteCaptureEntry {
  w: WriteCaptureFn;
  s: StoreWriteCaptureFn | undefined;
}

export interface WriteCaptureHandle {
  base: ScopeInstrumentation | undefined;
  captures: WriteCaptureEntry[];
  proxy: ScopeInstrumentation;
  synced: boolean;
}

const _instMux = /* @__PURE__ */ new WeakMap<ScopeImpl, WriteCaptureHandle>();

function syncProxy(mux: WriteCaptureHandle): void {
  const b = mux.base;
  const p = mux.proxy;
  p.onCompute = b?.onCompute;
  p.onFlush = b?.onFlush;
  p.onError = b?.onError;
  p.onLayerEvent = b?.onLayerEvent;
  mux.synced = b !== undefined;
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
  if (mux.captures.length > 0) {
    syncProxy(mux);
    sc._inst = mux.proxy;
  } else {
    sc._inst = inst;
  }
}

export function pushWriteCapture(
  sc: ScopeImpl,
  capture: WriteCaptureFn,
  storeCapture?: StoreWriteCaptureFn,
): WriteCaptureHandle {
  const entry: WriteCaptureEntry = { w: capture, s: storeCapture };
  let mux = _instMux.get(sc);
  if (mux === undefined) {
    const captures: WriteCaptureEntry[] = [entry];
    const m: WriteCaptureHandle = {
      base: sc._inst,
      captures,
      synced: false,
      proxy: {
        onWrite(atom, prevBase, nextBase, prevBaseVer) {
          const cap = captures[captures.length - 1];
          if (cap !== undefined) cap.w(atom, prevBase, nextBase, prevBaseVer);
          else m.base?.onWrite?.(atom, prevBase, nextBase, prevBaseVer);
        },
        onStoreWrite(store, prevBase, nextBase) {
          const cap = captures[captures.length - 1];
          if (cap?.s !== undefined) cap.s(store, prevBase, nextBase);
          else m.base?.onStoreWrite?.(store, prevBase, nextBase);
        },
        onCompute: undefined,
        onFlush: undefined,
        onError: undefined,
        onLayerEvent: undefined,
      },
    };
    _instMux.set(sc, m);
    mux = m;
  } else {
    if (mux.captures.length === 0 && sc._inst !== mux.proxy) mux.base = sc._inst;
    mux.captures.push(entry);
  }
  if (mux.captures.length === 1) {
    if (mux.base !== undefined || mux.synced) syncProxy(mux);
    sc._inst = mux.proxy;
  }
  return mux;
}

export function popWriteCapture(
  sc: ScopeImpl,
  mux: WriteCaptureHandle,
  capture: WriteCaptureFn,
): void {
  const caps = mux.captures;
  let idx = caps.length - 1;
  while (idx >= 0 && caps[idx]!.w !== capture) idx--;
  if (idx >= 0) caps.splice(idx, 1);
  if (caps.length === 0) sc._inst = mux.base;
}

export function shouldForwardCapturedWrite(mux: WriteCaptureHandle): boolean {
  return mux.captures.length > 1 || mux.base?.onWrite !== undefined;
}

export function shouldForwardCapturedStoreWrite(mux: WriteCaptureHandle): boolean {
  return mux.captures.length > 1 || mux.base?.onStoreWrite !== undefined;
}

export function emitCapturedWrite(
  mux: WriteCaptureHandle,
  atom: AtomNode<any>,
  prevBase: unknown,
  nextBase: unknown,
  prevBaseVer: number,
): void {
  const cap = mux.captures[mux.captures.length - 1];
  if (cap !== undefined) cap.w(atom, prevBase, nextBase, prevBaseVer);
  else mux.base?.onWrite?.(atom, prevBase, nextBase, prevBaseVer);
}

export function emitCapturedStoreWrite(
  mux: WriteCaptureHandle,
  store: DraftStoreTarget<any>,
  prevBase: unknown,
  nextBase: unknown,
): void {
  const cap = mux.captures[mux.captures.length - 1];
  if (cap?.s !== undefined) cap.s(store, prevBase, nextBase);
  else mux.base?.onStoreWrite?.(store, prevBase, nextBase);
}
