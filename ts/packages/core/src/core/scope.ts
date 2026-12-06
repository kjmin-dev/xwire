import {
  F_DIRTY,
  F_DISPOSED,
  F_ERROR,
  F_EXTERNAL,
  F_HAS_HOOKS,
  F_HAS_VALUE,
  F_IS_ATOM,
  F_IS_COMPUTED,
  F_IS_EFFECT,
  F_MUTABLE,
  F_PENDING,
  F_QUEUED,
  F_RECURSED_CHECK,
  F_UNWATCHED,
  F_USER_EFFECT,
  F_WATCHING,
} from './flags.ts';
import { isNotReady } from './not_ready.ts';
import {
  cleanOwner,
  dispatchOwnerError,
  disposeOwner,
  mkOwner,
  registerOwnerCleanup,
  runWithOwner,
  type OwnerNode,
} from './owner.ts';
import type {
  Atom,
  AtomOptions,
  CleanupFn,
  Computed,
  ComputedOptions,
  EffectFn,
  EffectOptions,
  EqualityFn,
  ReactiveScope,
  ReadableSignal,
  ScopeMode,
  ScopeOptions,
  SplitEffectOptions,
  Subscriber,
  Unsubscribe,
  UnwatchedHook,
  WatchCallback,
  WatchOptions,
  WatchedHook,
  WritableSignal,
} from './types.ts';

export type DepNode = AtomNode<any> | ComputedNode<any>;
export type SubNode = ComputedNode<any> | EffectNode;

export interface Link {
  d: DepNode;
  s: SubNode;
  v: number;
  p: Link | undefined;
  n: Link | undefined;
  a: Link | undefined;
  b: Link | undefined;
}

export interface EffectNode {
  _scope: ScopeImpl;
  flags: number;
  _f: Subscriber<any>;
  _d: Link;
  _q: EffectNode | undefined;
  _ep: EffectNode | undefined;
  _en: EffectNode | undefined;
}

export interface AtomExtSlot<T = any> {
  baseVal: T;
  baseVer: number;
  intents: unknown[] | undefined;
  onValueChange: ((atom: AtomNode<T>, nextVal: T) => void) | undefined;
  write(atom: AtomNode<T>, next: T | ((prev: T) => T)): void;
}

export interface DraftStoreTarget<T = any> {
  readonly _dep: AtomNode<number>;
  _draftRead(base: 'committed' | 'effective'): T;
  _draftVersion(base: 'committed' | 'effective'): number;
  _draftCommit(next: T): void;
  _draftSetKey?(prev: T, key: string | symbol, val: unknown): T;
}

export interface DraftInterceptor {
  readAtom<T>(atom: AtomNode<T>): T;
  writeAtom<T>(atom: AtomNode<T>, next: T | ((prev: T) => T)): void;
  readComputed<T>(comp: ComputedNode<T>): T;
  readStore<T>(store: DraftStoreTarget<T>): T;
  writeStore<T>(store: DraftStoreTarget<T>, next: T | ((prev: T) => T), raw?: boolean): void;
}

export interface ScopeInstrumentation {
  onCreate?: (node: DepNode, label?: string) => void;
  onWrite?: (
    atom: AtomNode<any>,
    prevBase: unknown,
    nextBase: unknown,
    prevBaseVer: number,
  ) => void;
  onOptimisticLayer?: (
    phase: 'create' | 'update' | 'revert' | 'settle' | 'error',
    layerId: number,
    target?: AtomNode<any>,
  ) => void;
  onStoreWrite?: (store: DraftStoreTarget<any>, prevBase: unknown, nextBase: unknown) => void;
  onCompute?: (comp: ComputedNode<any>, changed: boolean, durationMs: number) => void;
  onFlush?: (effectCount: number) => void;
  onError?: (err: unknown, source: 'compute' | 'effect' | 'flushHook') => void;
}

type HookEntry = [WatchedHook[], UnwatchedHook[], CleanupFn[]];

const F_ATOM_INIT = F_IS_ATOM | F_MUTABLE | F_HAS_VALUE;
const F_COMP_INIT = F_IS_COMPUTED | F_UNWATCHED | F_DIRTY;
const F_CHECK_MASK = F_UNWATCHED | F_DIRTY | F_PENDING;
const F_ATOM_EXT = F_IS_ATOM | F_EXTERNAL;

const noop = (): void => {};
const NO_ERR = {};

let _syncEvalScope: ScopeImpl | undefined;
let _lastHookErr: unknown = NO_ERR;
let _lastComputeErr: unknown = NO_ERR;

export function getSyncEvalScope(): ScopeImpl | undefined {
  return _syncEvalScope;
}

function mkLink(d: DepNode, s: SubNode, v: number, p?: Link, n?: Link): Link {
  return { d, s, v, p, n, a: undefined, b: undefined };
}

function addHook(dep: DepNode, fn: WatchedHook | UnwatchedHook, idx: 0 | 1): Unsubscribe {
  const hk = (dep._scope._hk ??= new WeakMap());
  let e = hk.get(dep);
  if (!e) hk.set(dep, (e = [[], [], []]));
  const arr = e[idx] as (WatchedHook | UnwatchedHook)[];
  const registration = () => fn();
  arr.push(registration);
  dep.flags |= F_HAS_HOOKS;
  return () => {
    const i = arr.indexOf(registration);
    if (i < 0) return;
    arr.splice(i, 1);
    if (!e[0].length && !e[1].length && !e[2].length) {
      hk.delete(dep);
      dep.flags &= ~F_HAS_HOOKS;
    }
  };
}

function fireHooks(dep: DepNode, idx: 0 | 1): unknown {
  const e = dep._scope._hk?.get(dep);
  if (!e) return NO_ERR;
  let firstError: unknown = NO_ERR;
  runUntracked(dep._scope, () => {
    if (idx) {
      for (const stop of [...e[2].splice(0), ...e[1]]) {
        try {
          stop();
        } catch (err) {
          if (firstError === NO_ERR) firstError = err;
        }
      }
    } else {
      for (const w of e[0].slice()) {
        const r = w();
        if (typeof r === 'function') e[2].push(r);
      }
    }
  });
  return firstError;
}

export function linkSub(link: Link): void {
  const dep = link.d;
  const prev = dep._st;
  link.a = prev;
  link.b = undefined;
  dep._st = link;
  if (prev !== undefined) {
    prev.b = link;
    return;
  }
  dep._subs = link;
  const df = dep.flags;
  if ((df & F_WATCHING) !== 0) return;
  dep.flags = (df & ~F_UNWATCHED) | F_WATCHING;
  if ((df & (F_HAS_HOOKS | F_UNWATCHED)) === 0) return;
  try {
    if ((df & F_HAS_HOOKS) !== 0) fireHooks(dep, 0);
    if ((df & F_UNWATCHED) !== 0 && dep._subs !== undefined) {
      const comp = dep as ComputedNode<any>;
      comp._r = undefined;
      for (let l = comp._deps; l !== undefined; l = l.n) {
        if (l.a === undefined && l.d._subs !== l) linkSub(l);
        if (l.d._version !== l.v) comp.flags |= F_DIRTY;
        else if ((l.d.flags & (F_DIRTY | F_PENDING)) !== 0) comp.flags |= F_PENDING;
      }
    }
  } catch (err) {
    unlinkSub(link, true);
    throw err;
  }
}

export function unlinkSub(link: Link, rollingBack = false): void {
  const dep = link.d;
  const prev = link.a;
  const next = link.b;
  if (prev === undefined && dep._subs !== link) return;
  link.a = link.b = undefined;
  if (next !== undefined) next.a = prev;
  else dep._st = prev;
  if (prev !== undefined) {
    prev.b = next;
  } else if ((dep._subs = next) === undefined) {
    if ((dep.flags & (F_IS_COMPUTED | F_HAS_HOOKS)) === 0) dep.flags &= ~F_WATCHING;
    else unwatch(dep, rollingBack);
  }
}

function unwatch(dep: DepNode, rollingBack: boolean): void {
  const df = dep.flags;
  let firstErr: unknown = NO_ERR;
  if (df & F_IS_COMPUTED) {
    const comp = dep as ComputedNode<any>;
    dep.flags = (df & ~(F_WATCHING | F_PENDING)) | F_UNWATCHED;
    comp._r = undefined;
    for (let l = comp._deps; l; l = l.n) {
      try {
        unlinkSub(l, rollingBack);
      } catch (err) {
        if (firstErr === NO_ERR) firstErr = err;
      }
    }
  } else {
    dep.flags = df & ~F_WATCHING;
  }
  if (df & F_HAS_HOOKS) {
    const e = fireHooks(dep, 1);
    if (firstErr === NO_ERR) firstErr = e;
  }
  if (!rollingBack && firstErr !== NO_ERR) throw firstErr;
}

function mergeRoot(dep: DepNode, sub: ComputedNode<any>): void {
  const df = dep.flags;
  if ((df & F_EXTERNAL) !== 0) {
    sub.flags |= F_EXTERNAL;
    sub._scope._hasExt = true;
  }
  const cr = sub._r;
  if (cr === sub) return;
  const isA = df & F_IS_ATOM;
  const dr = isA ? (df & F_EXTERNAL ? sub : dep) : ((dep as ComputedNode<any>)._r ?? sub);
  const dv = isA ? dep._version : (dep as ComputedNode<any>)._rv;
  if (!cr) {
    sub._r = dr;
    sub._rv = dv;
  } else if (cr !== dr || sub._rv !== dv) {
    sub._r = sub;
  }
}

export function linkDep(dep: DepNode, sub: ComputedNode<any>): void {
  const prev = sub._u;
  if (prev !== undefined && prev.d === dep) return;

  const cyc = sub._c;
  const next = prev !== undefined ? prev.n : sub._deps;
  if (next !== undefined && next.d === dep) {
    next.v = dep._version;
    dep._m = cyc;
    sub._u = next;
    if ((sub.flags & F_UNWATCHED) !== 0) {
      mergeRoot(dep, sub);
    } else if (sub._scope._hasExt && (dep.flags & F_EXTERNAL) !== 0) {
      sub.flags |= F_EXTERNAL;
    }
    return;
  }

  const seen = dep._m;
  if (seen >= cyc) {
    if (seen === cyc) return;
    for (let s = prev; s !== undefined; s = s.p) {
      if (s.d === dep) {
        dep._m = cyc;
        return;
      }
    }
  }

  dep._m = cyc;
  const link = mkLink(dep, sub, dep._version, prev, next);
  if (prev !== undefined) prev.n = link;
  else sub._deps = link;
  if (next !== undefined) next.p = link;
  sub._u = link;

  if ((sub.flags & F_UNWATCHED) !== 0) {
    mergeRoot(dep, sub);
  } else {
    if ((dep.flags & F_EXTERNAL) !== 0) {
      sub.flags |= F_EXTERNAL;
      sub._scope._hasExt = true;
    }
    linkSub(link);
  }
}

export function propagate(_source: DepNode, e: Link, scope: ScopeImpl): void {
  let stk: Link[] | undefined;
  let base = 0;
  let errStamp = 0;

  for (let top: Link | undefined = e; top !== undefined; top = top.b) {
    const sub = top.s;
    const f = sub.flags;

    if ((f & F_IS_EFFECT) !== 0) {
      if ((f & (F_QUEUED | F_DISPOSED)) === 0) {
        sub.flags = f | F_QUEUED;
        const eff = sub as EffectNode;
        if (scope._qt !== undefined) scope._qt._q = eff;
        else scope._qh = eff;
        scope._qt = eff;
      }
      continue;
    }

    const comp = sub as ComputedNode<any>;
    let child: Link | undefined;
    if ((f & (F_DIRTY | F_PENDING | F_ERROR)) === 0) {
      sub.flags = f | F_DIRTY;
      if (errStamp !== 0) comp._m = errStamp;
      child = comp._subs;
    } else {
      if ((f & F_ERROR) !== 0 && errStamp === 0) errStamp = ++scope._c;
      const clean = (f & (F_DIRTY | F_PENDING)) === 0 || (errStamp !== 0 && comp._m !== errStamp);
      if (errStamp !== 0) comp._m = errStamp;
      if (clean || (f & F_PENDING) !== 0) {
        sub.flags = (f & ~(F_PENDING | F_ERROR)) | F_DIRTY;
      }
      if (clean) child = comp._subs;
    }

    if (child === undefined) continue;

    let cur: Link = child;
    for (;;) {
      const csub = cur.s;
      const cf = csub.flags;

      if ((cf & (F_IS_EFFECT | F_DIRTY | F_PENDING | F_ERROR)) === 0) {
        csub.flags = cf | F_PENDING;
        const ccomp = csub as ComputedNode<any>;
        if (errStamp !== 0) ccomp._m = errStamp;
        const nextChild = ccomp._subs;
        if (nextChild !== undefined) {
          if (cur.b !== undefined) {
            if (stk === undefined) {
              stk = scope._stk;
              base = stk.length;
            }
            stk.push(cur.b);
          }
          cur = nextChild;
          continue;
        }
      } else if ((cf & F_IS_EFFECT) !== 0) {
        if ((cf & (F_QUEUED | F_DISPOSED)) === 0) {
          csub.flags = cf | F_QUEUED;
          const eff = csub as EffectNode;
          if (scope._qt !== undefined) scope._qt._q = eff;
          else scope._qh = eff;
          scope._qt = eff;
        }
      } else if (errStamp !== 0 || (cf & F_ERROR) !== 0) {
        const ccomp = csub as ComputedNode<any>;
        if (errStamp === 0) errStamp = ++scope._c;
        if (ccomp._m !== errStamp) {
          ccomp._m = errStamp;
          csub.flags = (cf & ~(F_PENDING | F_ERROR)) | ((cf & F_DIRTY) !== 0 ? F_DIRTY : F_PENDING);
          const nextChild = ccomp._subs;
          if (nextChild !== undefined) {
            if (cur.b !== undefined) {
              if (stk === undefined) {
                stk = scope._stk;
                base = stk.length;
              }
              stk.push(cur.b);
            }
            cur = nextChild;
            continue;
          }
        }
      }

      if (cur.b !== undefined) cur = cur.b;
      else if (stk !== undefined && stk.length > base) cur = stk.pop()!;
      else break;
    }
  }
}

function eqSafe<T>(node: ComputedNode<T>, scope: ScopeImpl, eq: EqualityFn<T>, next: T): boolean {
  try {
    return !eq(node._val, next);
  } catch (err) {
    node._r = undefined;
    safeOnError(scope, err, 'compute', true);
    throw err;
  }
}

function updateComputedWatched<T>(node: ComputedNode<T>, scope: ScopeImpl): void {
  const pf = node.flags;
  if ((pf & F_RECURSED_CHECK) !== 0) throw new Error('Cycle');
  const prevSub = scope._sub;
  const prevEval = _syncEvalScope;
  const inst = scope._inst;
  const onComp = inst !== undefined && (pf & F_USER_EFFECT) === 0 ? inst.onCompute : undefined;
  const t0 = onComp !== undefined ? performance.now() : 0;

  scope._sub = node;
  _syncEvalScope = scope;
  node._c = ++scope._c;
  node._u = undefined;
  node.flags = (pf & ~(F_PENDING | F_EXTERNAL)) | F_DIRTY | F_ERROR | F_RECURSED_CHECK;

  let next: T;
  try {
    next = node._f(node._val);
  } catch (err) {
    if (!isNotReady(err)) {
      safeOnError(scope, err, (pf & F_USER_EFFECT) !== 0 ? 'effect' : 'compute', true);
    }
    throw err;
  } finally {
    scope._sub = prevSub;
    _syncEvalScope = prevEval;
    node.flags &= ~F_RECURSED_CHECK;
  }

  const eq = node._eq;
  const changed =
    (pf & F_HAS_VALUE) === 0 ||
    (eq === undefined ? !Object.is(node._val, next) : eqSafe(node, scope, eq, next));

  node.flags &= ~(F_DIRTY | F_ERROR);
  if (changed) {
    node.flags |= F_HAS_VALUE;
    node._val = next;
    node._version++;
    for (let l = node._subs; l !== undefined; l = l.b) {
      const sf = l.s.flags;
      if ((sf & (F_PENDING | F_DIRTY)) === F_PENDING) {
        l.s.flags = (sf & ~F_PENDING) | F_DIRTY;
      }
    }
  }

  const tail = node._u as Link | undefined;
  let stale: Link | undefined = tail !== undefined ? tail.n : node._deps;
  let staleErr: unknown = NO_ERR;
  if (stale !== undefined) {
    if (tail !== undefined) tail.n = undefined;
    else node._deps = undefined;
    do {
      const nx: Link | undefined = stale.n;
      stale.p = stale.n = undefined;
      try {
        unlinkSub(stale);
      } catch (err) {
        if (staleErr === NO_ERR) staleErr = err;
      }
      stale = nx;
    } while (stale !== undefined);
  }

  if (onComp !== undefined) onComp(node, changed, performance.now() - t0);
  if (staleErr !== NO_ERR) throw staleErr;
}

function updateComputedUnwatched<T>(node: ComputedNode<T>, scope: ScopeImpl): void {
  const pf = node.flags;
  if ((pf & F_RECURSED_CHECK) !== 0) throw new Error('Cycle');
  const prevSub = scope._sub;
  const prevEval = _syncEvalScope;
  const inst = scope._inst;
  const onComp = inst !== undefined && (pf & F_USER_EFFECT) === 0 ? inst.onCompute : undefined;
  const t0 = onComp !== undefined ? performance.now() : 0;

  scope._sub = node;
  _syncEvalScope = scope;
  node._c = ++scope._c;
  node._u = undefined;
  node._r = undefined;
  node.flags = (pf & ~(F_PENDING | F_EXTERNAL)) | F_DIRTY | F_ERROR | F_RECURSED_CHECK;

  let next: T;
  try {
    next = node._f(node._val);
  } catch (err) {
    node._r = undefined;
    if (!isNotReady(err)) {
      safeOnError(scope, err, (pf & F_USER_EFFECT) !== 0 ? 'effect' : 'compute', true);
    }
    throw err;
  } finally {
    scope._sub = prevSub;
    _syncEvalScope = prevEval;
    node.flags &= ~F_RECURSED_CHECK;
  }

  const eq = node._eq;
  const changed =
    (pf & F_HAS_VALUE) === 0 ||
    (eq === undefined ? !Object.is(node._val, next) : eqSafe(node, scope, eq, next));

  node.flags &= ~(F_DIRTY | F_ERROR);
  if ((node._r as DepNode | undefined) === node) node._r = undefined;
  if (changed) {
    node.flags |= F_HAS_VALUE;
    node._val = next;
    node._version++;
    for (let l = node._subs; l !== undefined; l = l.b) {
      const sf = l.s.flags;
      if ((sf & (F_PENDING | F_DIRTY)) === F_PENDING) {
        l.s.flags = (sf & ~F_PENDING) | F_DIRTY;
      }
    }
  }

  const tail = node._u as Link | undefined;
  let stale: Link | undefined = tail !== undefined ? tail.n : node._deps;
  let staleErr: unknown = NO_ERR;
  if (stale !== undefined) {
    if (tail !== undefined) tail.n = undefined;
    else node._deps = undefined;
    const watched = (node.flags & F_UNWATCHED) === 0;
    do {
      const nx: Link | undefined = stale.n;
      stale.p = stale.n = undefined;
      if (watched) {
        try {
          unlinkSub(stale);
        } catch (err) {
          if (staleErr === NO_ERR) staleErr = err;
        }
      }
      stale = nx;
    } while (stale !== undefined);
  }

  if (onComp !== undefined) onComp(node, changed, performance.now() - t0);
  if (staleErr !== NO_ERR) throw staleErr;
}

function updateComputed<T>(node: ComputedNode<T>, scope: ScopeImpl): void {
  if ((node.flags & F_UNWATCHED) === 0) updateComputedWatched(node, scope);
  else updateComputedUnwatched(node, scope);
}

// Fast-path watched-only Pull (zero _m/_r/F_EXTERNAL/try-catch overhead in hot loop)
function checkWatched(root: ComputedNode<any>, scope: ScopeImpl, base: number): void {
  const stk = scope._stk;
  let cur = root;
  let l = root._deps;

  outer: for (;;) {
    while (l !== undefined) {
      const dep = l.d;
      if (dep._version !== l.v) break;
      const df = dep.flags;
      if ((df & F_DIRTY) !== 0) {
        updateComputed(dep as ComputedNode<any>, scope);
        if (dep._version !== l.v) break;
      } else if ((df & F_PENDING) !== 0) {
        stk.push(l);
        cur = dep as ComputedNode<any>;
        l = cur._deps;
        continue;
      }
      l = l.n;
    }

    if (l === undefined) {
      cur.flags &= ~F_PENDING;
      if (stk.length === base) return;
      const pl = stk.pop()!;
      cur = pl.s as ComputedNode<any>;
      l = pl.n;
      continue;
    }

    while (stk.length > base) {
      const pl = stk.pop()!;
      const pc = pl.d as ComputedNode<any>;
      updateComputed(pc, scope);
      if (pc._version === pl.v) {
        cur = pl.s as ComputedNode<any>;
        l = pl.n;
        continue outer;
      }
    }
    updateComputed(root, scope);
    return;
  }
}

function pullSlow(root: ComputedNode<any>, scope: ScopeImpl, base: number): void {
  const stk = scope._stk;
  const stamp = ++scope._c;
  let cur = root;
  let l = root._deps;

  outer: for (;;) {
    while (l !== undefined) {
      const dep = l.d;
      const df = dep.flags;
      if ((df & F_ATOM_EXT) === F_ATOM_EXT) runUntracked(scope, () => dep.get());
      if (dep._version !== l.v) break;
      if ((df & F_DIRTY) !== 0) {
        updateComputed(dep as ComputedNode<any>, scope);
        if (dep._version !== l.v) break;
      } else if ((df & F_UNWATCHED) !== 0 ? dep._m !== stamp : (df & F_PENDING) !== 0) {
        const cd = dep as ComputedNode<any>;
        if ((df & F_UNWATCHED) !== 0 && cd._r !== undefined && cd._r._version === cd._rv) {
          cd._m = stamp;
        } else {
          stk.push(l);
          cur = cd;
          l = cd._deps;
          continue;
        }
      }
      l = l.n;
    }

    if (l === undefined) {
      cur.flags &= ~F_PENDING;
      cur._m = stamp;
      cur._r = undefined;
      if (stk.length === base) return;
      const pl = stk.pop()!;
      cur = pl.s as ComputedNode<any>;
      l = pl.n;
      continue;
    }

    while (stk.length > base) {
      const pl = stk.pop()!;
      const pc = pl.d as ComputedNode<any>;
      updateComputed(pc, scope);
      if (pc._version === pl.v) {
        cur = pl.s as ComputedNode<any>;
        l = pl.n;
        continue outer;
      }
    }
    updateComputed(root, scope);
    return;
  }
}

function pull(root: ComputedNode<any>, f: number, scope: ScopeImpl): void {
  if ((f & F_DIRTY) !== 0) {
    updateComputed(root, scope);
    return;
  }
  const base = scope._stk.length;
  try {
    if ((f & (F_UNWATCHED | F_EXTERNAL)) === 0) checkWatched(root, scope, base);
    else pullSlow(root, scope, base);
  } catch (e) {
    scope._stk.length = base;
    throw e;
  }
}

function drainHooks(scope: ScopeImpl, hooks: Set<() => void>): void {
  try {
    for (const fn of hooks) {
      hooks.delete(fn);
      fn();
    }
    if (hooks.size === 0 && scope._flushHooks === hooks) scope._flushHooks = undefined;
  } catch (err) {
    if (hooks.size === 0 && scope._flushHooks === hooks) scope._flushHooks = undefined;
    _lastHookErr = err;
    throw err;
  }
}

// Zero-try happy-path drain for V8 TurboFan inlining (recovers ~20-25ns on B1)
function _drain(scope: ScopeImpl): number {
  let count = 0;
  for (;;) {
    const hooks = scope._flushHooks;
    if (hooks !== undefined) {
      if (hooks.size > 0) {
        drainHooks(scope, hooks);
        continue;
      }
      scope._flushHooks = undefined;
    }
    const eff = scope._qh;
    if (eff === undefined) return count;
    const next = eff._q;
    eff._q = undefined;
    if ((scope._qh = next) === undefined) scope._qt = undefined;
    if (((eff.flags &= ~F_QUEUED) & F_DISPOSED) === 0) {
      const link = eff._d;
      const tgt = link.d;
      const tf = tgt.flags;
      if ((tf & (F_DIRTY | F_PENDING)) !== 0) pull(tgt as ComputedNode<any>, tf, scope);
      if ((eff.flags & F_DISPOSED) === 0 && link.v !== tgt._version) {
        link.v = tgt._version;
        count++;
        eff._f(tgt._val);
      }
    }
  }
}

function _flushFast(scope: ScopeImpl): number {
  const eff = scope._qh;
  if (eff !== undefined && eff._q === undefined && scope._flushHooks === undefined) {
    scope._qh = scope._qt = undefined;
    let count = 0;
    if (((eff.flags &= ~F_QUEUED) & F_DISPOSED) === 0) {
      const link = eff._d;
      const tgt = link.d;
      const tf = tgt.flags;
      if ((tf & (F_DIRTY | F_PENDING)) !== 0) pull(tgt as ComputedNode<any>, tf, scope);
      if ((eff.flags & F_DISPOSED) === 0 && link.v !== tgt._version) {
        link.v = tgt._version;
        count = 1;
        eff._f(tgt._val);
      }
    }
    if (scope._qh === undefined && scope._flushHooks === undefined) return count;
    return count + _drain(scope);
  }
  return _drain(scope);
}

function safeOnError(
  scope: ScopeImpl,
  err: unknown,
  source: 'compute' | 'effect' | 'flushHook',
  fromUpdate?: boolean,
): void {
  const onError = scope._inst?.onError;
  if (onError === undefined) return;
  if (fromUpdate && scope._batchDepth > 0) _lastComputeErr = err;
  try {
    onError(err, source);
  } catch {
    // Keep error recovery and sibling draining intact if an error reporter throws.
  }
}

function reportDrainErr(scope: ScopeImpl, err: unknown): void {
  const isHook = _lastHookErr === err;
  if (isHook) _lastHookErr = NO_ERR;
  const wasComp = _lastComputeErr === err;
  if (wasComp) _lastComputeErr = NO_ERR;
  if (!wasComp && !isNotReady(err)) safeOnError(scope, err, isHook ? 'flushHook' : 'effect');
}

function _drainErr(scope: ScopeImpl, firstErr: unknown): number {
  reportDrainErr(scope, firstErr);
  let count = 0;
  while (scope._qh || scope._flushHooks?.size) {
    try {
      count += _drain(scope);
    } catch (e) {
      reportDrainErr(scope, e);
    }
  }
  return count;
}

function flushScopeNow(scope: ScopeImpl): void {
  scope._batchDepth++;
  const prevSub = scope._sub;
  scope._sub = undefined;
  let count = 0;
  try {
    count = _flushFast(scope);
  } catch (err) {
    count += _drainErr(scope, err);
    if (scope._batchDepth === 1) _lastComputeErr = _lastHookErr = NO_ERR;
    throw err;
  } finally {
    scope._sub = prevSub;
    scope._batchDepth--;
    const inst = scope._inst;
    if (inst !== undefined && inst.onFlush !== undefined) inst.onFlush(count);
  }
}

function scheduleFlush(scope: ScopeImpl): void {
  if (scope._schedPending) return;
  scope._schedPending = true;
  try {
    scope._sched!(() => {
      scope._schedPending = false;
      if (
        !scope._disposed &&
        scope._batchDepth === 0 &&
        (scope._qh !== undefined || (scope._flushHooks !== undefined && scope._flushHooks.size > 0))
      ) {
        flushScopeNow(scope);
      }
    });
  } catch (err) {
    scope._schedPending = false;
    throw err;
  }
}

export function flushScope(scope: ScopeImpl): void {
  if (scope._sched !== undefined) {
    scheduleFlush(scope);
    return;
  }
  flushScopeNow(scope);
}

export function emitAtom<T>(node: AtomNode<T>, val: T): void {
  node._val = val;
  node._version++;
  const subs = node._subs;
  if (subs !== undefined) {
    const sc = node._scope;
    propagate(node, subs, sc);
    if (sc._batchDepth === 0 && sc._qh !== undefined) flushScope(sc);
  }
}

function setAtomSlow<T>(node: AtomNode<T>, next: T | ((prev: T) => T), raw: boolean): void {
  const sc = node._scope;
  const v = raw ? () => next as T : next;
  if (sc._draft) sc._draft.writeAtom(node, v);
  else node._ext!.write(node, v);
}

function setAtom<T>(node: AtomNode<T>, next: T | ((prev: T) => T), raw: boolean): void {
  const sc = node._scope;
  if (sc._draft !== undefined || node._ext !== undefined) {
    setAtomSlow(node, next, raw);
    return;
  }
  const prev = node._val;
  const val = !raw && typeof next === 'function' ? (next as (p: T) => T)(prev) : (next as T);
  const eq = node._eq;
  if (eq !== undefined ? eq(prev, val) : Object.is(prev, val)) return;
  const prevVer = node._version;
  node._val = val;
  node._version = prevVer + 1;
  const subs = node._subs;
  if (subs !== undefined) propagate(node, subs, sc);
  const inst = sc._inst;
  if (inst !== undefined && inst.onWrite !== undefined) inst.onWrite(node, prev, val, prevVer);
  if (sc._batchDepth === 0 && sc._qh !== undefined) flushScope(sc);
}

export function runUntracked<R>(scope: ScopeImpl, fn: () => R): R {
  const prev = scope._sub;
  scope._sub = undefined;
  try {
    return fn();
  } finally {
    scope._sub = prev;
  }
}

function runBatch<R>(scope: ScopeImpl, fn: () => R): R {
  scope._batchDepth++;
  try {
    return fn();
  } finally {
    if (!--scope._batchDepth && (scope._qh || scope._flushHooks?.size)) flushScope(scope);
  }
}

function linkEffect(sc: ScopeImpl, eff: EffectNode): void {
  const head = sc._eh;
  eff._en = head;
  eff._ep = undefined;
  if (head) head._ep = eff;
  sc._eh = eff;
}

function unlinkEffect(sc: ScopeImpl, eff: EffectNode): void {
  const prev = eff._ep;
  const next = eff._en;
  eff._ep = eff._en = undefined;
  if (prev) prev._en = next;
  else if (sc._eh === eff) sc._eh = next;
  if (next) next._ep = prev;
}

export function registerScopeCleanup(sc: ScopeImpl, fn: CleanupFn): Unsubscribe {
  if (sc._disposed) return noop;
  const set = (sc._cleanups ??= new Set());
  set.add(fn);
  return () => {
    set.delete(fn);
  };
}

function finishSub(
  sc: ScopeImpl,
  eff: EffectNode,
  link: Link,
  registerOwner: boolean,
): Unsubscribe {
  linkEffect(sc, eff);
  const unsub = (): void => {
    if ((eff.flags & F_DISPOSED) === 0) {
      eff.flags |= F_DISPOSED;
      eff._f = noop;
      unlinkEffect(sc, eff);
      unlinkSub(link);
    }
  };
  if (registerOwner && sc._owner !== undefined) registerOwnerCleanup(sc._owner, unsub);
  return unsub;
}

function subscribeDep<T>(
  sc: ScopeImpl,
  target: DepNode,
  listener: Subscriber<T>,
  registerOwner = true,
): Unsubscribe {
  if (sc._batchDepth < 0) return noop;

  const tf = target.flags;
  if ((tf & F_IS_ATOM) !== 0) {
    const hasHooks = (tf & F_HAS_HOOKS) !== 0;
    const eff: EffectNode = {
      _scope: sc,
      flags: F_IS_EFFECT,
      _f: hasHooks ? noop : listener,
      _d: undefined as unknown as Link,
      _q: undefined,
      _ep: undefined,
      _en: undefined,
    };
    const link = mkLink(target, eff, target._version);
    eff._d = link;
    linkSub(link);
    if (hasHooks) {
      link.v = target._version;
      eff._f = listener;
      if (sc._disposed) {
        eff.flags |= F_DISPOSED;
        unlinkSub(link);
        return noop;
      }
    }
    return finishSub(sc, eff, link, registerOwner);
  }

  if ((tf & F_CHECK_MASK) !== 0) {
    runUntracked(sc, () => pull(target as ComputedNode<T>, target.flags, sc));
  }

  const eff: EffectNode = {
    _scope: sc,
    flags: F_IS_EFFECT,
    _f: noop,
    _d: undefined as unknown as Link,
    _q: undefined,
    _ep: undefined,
    _en: undefined,
  };
  const link = mkLink(target, eff, target._version);
  eff._d = link;
  linkSub(link);

  try {
    if ((target.flags & (F_DIRTY | F_PENDING)) !== 0) {
      runUntracked(sc, () => pull(target as ComputedNode<T>, target.flags, sc));
    }
    link.v = target._version;
    eff._f = listener;
  } catch (err) {
    eff.flags |= F_DISPOSED;
    unlinkSub(link, true);
    throw err;
  }

  if (sc._disposed) {
    eff.flags |= F_DISPOSED;
    unlinkSub(link);
    return noop;
  }
  return finishSub(sc, eff, link, registerOwner);
}

function subscribeSignal<T>(
  scope: ScopeImpl,
  sig: ReadableSignal<T>,
  listener: Subscriber<T>,
): Unsubscribe {
  if (scope._batchDepth < 0) return noop;
  if (sig instanceof BaseNode) {
    return subscribeDep((sig as DepNode)._scope, sig as DepNode, listener);
  }
  const dep = resolveDepNode(sig);
  const sigScope = dep !== undefined ? dep._scope : scope;
  if (sigScope._batchDepth < 0) return noop;
  return subscribeDep(sigScope, new ComputedNode<T>(sigScope, () => sig.get()), listener);
}

function execOwned(owner: OwnerNode, fn: () => CleanupFn | void): void {
  runWithOwner(owner, () => {
    try {
      const ret = fn();
      if (typeof ret === 'function') registerOwnerCleanup(owner, ret);
    } catch (err) {
      if (!dispatchOwnerError(owner, err)) throw err;
    }
  });
}

function bindOwnedStop(scope: ScopeImpl, owner: OwnerNode, stop: Unsubscribe): Unsubscribe {
  const dispose = (): void => {
    disposeOwner(owner);
  };
  if (scope._disposed) {
    stop();
    dispose();
    return noop;
  }
  const unreg = registerScopeCleanup(scope, dispose);
  owner._od = () => {
    unreg();
    stop();
  };
  return dispose;
}

function disposeSafe(fn: CleanupFn): void {
  try {
    fn();
  } catch {
    // Preserve original error.
  }
}

function createEffect(scope: ScopeImpl, fn: EffectFn): Unsubscribe {
  if (scope._batchDepth < 0) return noop;
  const owner = mkOwner(scope, scope._owner);
  let runVer = 0;
  const onClean = (cb: CleanupFn): void => registerOwnerCleanup(owner, cb);
  const runner = new ComputedNode<number>(scope, () => {
    cleanOwner(owner);
    if (!owner.disposed) execOwned(owner, () => fn(onClean));
    return ++runVer;
  });
  runner.flags |= F_USER_EFFECT;
  let stop!: Unsubscribe;
  try {
    stop = subscribeDep(scope, runner, noop, false);
  } catch (err) {
    disposeSafe(() => disposeOwner(owner));
    throw err;
  }
  return bindOwnedStop(scope, owner, stop);
}

function createSplitEffect<T>(
  scope: ScopeImpl,
  compute: (prev: T | undefined) => T,
  apply: (value: T, prev: T | undefined) => CleanupFn | void,
  options?: SplitEffectOptions<T>,
): Unsubscribe {
  if (scope._batchDepth < 0) return noop;
  const owner = mkOwner(scope, scope._owner);
  let prevVal: T | undefined;
  const runApply = (val: T): void => {
    cleanOwner(owner);
    if (owner.disposed) return;
    const prev = prevVal;
    prevVal = val;
    runUntracked(scope, () => execOwned(owner, () => apply(val, prev)));
  };
  const comp = new ComputedNode<T>(scope, compute, options);
  let stop!: Unsubscribe;
  try {
    stop = subscribeDep(scope, comp, runApply, false);
  } catch (err) {
    disposeSafe(() => disposeOwner(owner));
    throw err;
  }
  const dispose = bindOwnedStop(scope, owner, stop);
  try {
    runApply(comp._val);
  } catch (err) {
    disposeSafe(dispose);
    throw err;
  }
  return dispose;
}

function createWatch<T>(
  scope: ScopeImpl,
  source: ReadableSignal<T>,
  callback: WatchCallback<T>,
  options?: WatchOptions<T>,
): Unsubscribe {
  if (scope._batchDepth < 0) return noop;
  const owner = mkOwner(scope, scope._owner);
  const eq = options?.equals;
  const onClean = (cb: CleanupFn): void => registerOwnerCleanup(owner, cb);
  let prevVal!: T;
  const invoke = (next: T, prev: T | undefined): void => {
    cleanOwner(owner);
    if (!owner.disposed) {
      runUntracked(scope, () => execOwned(owner, () => callback(next, prev, onClean)));
    }
  };
  let stop!: Unsubscribe;
  try {
    stop = runWithOwner(undefined, () =>
      scope.subscribe(source, (next) => {
        if (owner.disposed || (eq !== undefined && eq(prevVal, next))) return;
        const prev = prevVal;
        prevVal = next;
        invoke(next, prev);
      }),
    );
    prevVal = runUntracked(scope, () => source.get());
  } catch (err) {
    disposeSafe(() => disposeOwner(owner));
    throw err;
  }
  const dispose = bindOwnedStop(scope, owner, stop);
  if (options?.immediate) {
    try {
      invoke(prevVal, undefined);
    } catch (err) {
      disposeSafe(dispose);
      throw err;
    }
  }
  return dispose;
}

abstract class BaseNode<T = any> {
  abstract get(): T;
  declare _scope: ScopeImpl;
  declare flags: number;
  declare _version: number;
  declare _m: number;
  declare _val: T;
  declare _eq: EqualityFn<T> | undefined;
  declare _subs: Link | undefined;
  declare _st: Link | undefined;

  constructor(scope: ScopeImpl, flags: number, val: T, options?: ComputedOptions<T>) {
    this._scope = scope;
    this.flags = flags;
    this._version = 0;
    this._m = 0;
    this._val = val;
    this._eq = undefined;
    this._subs = undefined;
    this._st = undefined;
    scope._inst?.onCreate?.(this as unknown as DepNode, options?.label);
    if (options) {
      this._eq = options.equals;
      if (options.onWatched) addHook(this as unknown as DepNode, options.onWatched, 0);
      if (options.onUnwatched) addHook(this as unknown as DepNode, options.onUnwatched, 1);
    }
  }

  peek(): T {
    const sc = this._scope;
    const prev = sc._sub;
    sc._sub = undefined;
    try {
      return this.get();
    } finally {
      sc._sub = prev;
    }
  }

  subscribe(listener: Subscriber<T>): Unsubscribe {
    return subscribeDep(this._scope, this as unknown as DepNode, listener);
  }
}

export class AtomNode<T = any> extends BaseNode<T> implements Atom<T> {
  declare _ext: AtomExtSlot<T> | undefined;

  constructor(scope: ScopeImpl, initial: T, options?: AtomOptions<T>) {
    super(scope, F_ATOM_INIT, initial, options);
    this._ext = undefined;
  }

  get(): T {
    const sc = this._scope;
    if (sc._draft) return sc._draft.readAtom(this);
    if (sc._sub) linkDep(this, sc._sub);
    return this._val;
  }

  override peek(): T {
    if ((this.flags & F_EXTERNAL) === 0) {
      const sc = this._scope;
      return sc._draft !== undefined ? sc._draft.readAtom(this) : this._val;
    }
    const sc = this._scope;
    const prev = sc._sub;
    sc._sub = undefined;
    try {
      return this.get();
    } finally {
      sc._sub = prev;
    }
  }

  set(next: T | ((prev: T) => T)): void {
    const sc = this._scope;
    if (
      sc._draft === undefined &&
      this._ext === undefined &&
      this._eq === undefined &&
      sc._inst === undefined
    ) {
      const prev = this._val;
      const val = typeof next === 'function' ? (next as (p: T) => T)(prev) : next;
      if (Object.is(prev, val)) return;
      this._val = val;
      this._version++;
      const subs = this._subs;
      if (subs !== undefined) {
        propagate(this, subs, sc);
        if (sc._batchDepth === 0 && sc._qh !== undefined) flushScope(sc);
      }
      return;
    }
    setAtom(this, next, false);
  }

  setValue(value: T): void {
    const sc = this._scope;
    if (
      sc._draft === undefined &&
      this._ext === undefined &&
      this._eq === undefined &&
      sc._inst === undefined
    ) {
      if (Object.is(this._val, value)) return;
      this._val = value;
      this._version++;
      const subs = this._subs;
      if (subs !== undefined) {
        propagate(this, subs, sc);
        if (sc._batchDepth === 0 && sc._qh !== undefined) flushScope(sc);
      }
      return;
    }
    setAtom(this, value, true);
  }
}

export class ComputedNode<T = any> extends BaseNode<T> implements Computed<T> {
  declare _f: (prev?: T) => T;
  declare _deps: Link | undefined;
  declare _u: Link | undefined;
  declare _c: number;
  declare _r: DepNode | undefined;
  declare _rv: number;

  constructor(scope: ScopeImpl, fn: (prev?: T) => T, options?: ComputedOptions<T>) {
    super(scope, F_COMP_INIT, undefined as unknown as T, options);
    this._f = fn;
    this._deps = undefined;
    this._u = undefined;
    this._c = 0;
    this._r = undefined;
    this._rv = 0;
  }

  get(): T {
    const sc = this._scope;
    if (sc._draft) return sc._draft.readComputed(this);
    const f = this.flags;
    if (
      f & F_CHECK_MASK &&
      (f & (F_DIRTY | F_PENDING) || !this._r || this._r._version !== this._rv)
    ) {
      pull(this, f, sc);
    }
    if (sc._sub) linkDep(this, sc._sub);
    return this._val;
  }
}

export function isDepNode(sig: unknown): sig is DepNode {
  return sig instanceof BaseNode;
}

export function resolveDepNode(sig: unknown): DepNode | undefined {
  if (sig instanceof BaseNode) return sig as DepNode;
  const dep = sig != null ? (sig as { _dep?: unknown })._dep : undefined;
  return dep instanceof BaseNode ? (dep as DepNode) : undefined;
}

interface KeyedSignals extends Map<string, WritableSignal<any>> {
  reverse?: WeakMap<object, string>;
}

export class ScopeImpl implements ReactiveScope {
  declare readonly mode: ScopeMode;
  declare _disposed: boolean;
  declare _batchDepth: number;
  declare _c: number;
  declare _stk: Link[];
  declare _sub: ComputedNode<any> | undefined;
  declare _qh: EffectNode | undefined;
  declare _qt: EffectNode | undefined;
  declare _eh: EffectNode | undefined;
  declare _hk: WeakMap<DepNode, HookEntry> | undefined;
  declare _draft: DraftInterceptor | undefined;
  declare _flushHooks: Set<() => void> | undefined;
  declare _cleanups: Set<CleanupFn> | undefined;
  declare _keyed: KeyedSignals | undefined;
  declare _hydrated: Map<string, unknown> | undefined;
  declare _hydrating: boolean | undefined;
  declare _hasExt: boolean;
  declare _inst: ScopeInstrumentation | undefined;
  declare _sched: ((flush: () => void) => void) | undefined;
  declare _schedPending: boolean;
  declare _owner: OwnerNode | undefined;

  constructor(options?: ScopeOptions) {
    const isSsr = options?.mode === 'ssr';
    this.mode = isSsr ? 'ssr' : 'client';
    this._disposed = false;
    this._batchDepth = isSsr ? -(1 << 29) : 0;
    this._c = 0;
    this._stk = [];
    this._sub = undefined;
    this._qh = undefined;
    this._qt = undefined;
    this._eh = undefined;
    this._hk = undefined;
    this._draft = undefined;
    this._flushHooks = undefined;
    this._cleanups = undefined;
    this._keyed = undefined;
    this._hydrated = undefined;
    this._hydrating = undefined;
    this._hasExt = false;
    this._inst = undefined;
    const sched = options?.scheduler;
    this._sched =
      sched === 'microtask'
        ? (fn) => {
            queueMicrotask(fn);
          }
        : typeof sched === 'function'
          ? sched
          : undefined;
    this._schedPending = false;
    this._owner = undefined;
  }

  get disposed(): boolean {
    return this._disposed;
  }

  atom<T>(initial: T, options?: AtomOptions<T>): AtomNode<T> {
    let val = initial;
    const key = options?.key;
    if (key !== undefined) {
      const hyd = this._hydrated;
      if (hyd?.has(key)) {
        val = hyd.get(key) as T;
        hyd.delete(key);
        if (!hyd.size) this._hydrated = undefined;
      }
    }
    const node = new AtomNode<T>(this, val, options);
    if (key !== undefined) this.registerKey(key, node);
    return node;
  }

  registerKey(key: string, signal: WritableSignal<any>): void {
    if (this._disposed) return;
    const keyed: KeyedSignals = (this._keyed ??= new Map());
    keyed.set(key, signal);
    keyed.reverse = undefined;
  }

  computed<T>(fn: (prev?: T) => T, options?: ComputedOptions<T>): ComputedNode<T> {
    return new ComputedNode<T>(this, fn, options);
  }

  subscribe<T>(sig: ReadableSignal<T>, listener: Subscriber<T>): Unsubscribe {
    if (this._batchDepth < 0) return noop;
    let source: ScopeImpl;
    let stop: Unsubscribe;
    if (sig instanceof BaseNode) {
      source = (sig as DepNode)._scope;
      stop = subscribeDep(source, sig as DepNode, listener);
    } else {
      const dep = resolveDepNode(sig);
      source = dep !== undefined ? dep._scope : this;
      if (source._batchDepth < 0) return noop;
      stop = subscribeDep(source, new ComputedNode<T>(source, () => sig.get()), listener);
    }
    if (source === this || stop === noop) return stop;
    // An explicitly owned cross-scope subscription ends with either graph.
    if (this._disposed) {
      stop();
      return noop;
    }
    const detach = (): void => {
      unlinkOwner();
      unlinkSource();
      stop();
    };
    const unlinkOwner = registerScopeCleanup(this, detach);
    const unlinkSource = registerScopeCleanup(source, detach);
    return detach;
  }

  effect(fn: EffectFn): Unsubscribe;
  effect<T>(
    compute: (prev: T | undefined) => T,
    apply: (value: T, prev: T | undefined) => CleanupFn | void,
    options?: SplitEffectOptions<T>,
  ): Unsubscribe;
  effect<T>(
    fnOrCompute: EffectFn | ((prev: T | undefined) => T),
    apply?: (value: T, prev: T | undefined) => CleanupFn | void,
    options?: SplitEffectOptions<T>,
  ): Unsubscribe {
    if (typeof apply === 'function') {
      return createSplitEffect(this, fnOrCompute as (prev: T | undefined) => T, apply, options);
    }
    return createEffect(this, fnOrCompute as EffectFn);
  }

  watch<T>(
    source: ReadableSignal<T>,
    callback: WatchCallback<T>,
    options?: WatchOptions<T>,
  ): Unsubscribe {
    return createWatch(this, source, callback, options);
  }

  batch<R>(fn: () => R): R {
    return runBatch(this, fn);
  }

  untracked<R>(fn: () => R): R {
    return runUntracked(this, fn);
  }

  flush(): void {
    if (this._disposed || this._batchDepth !== 0) return;
    this._schedPending = false;
    if (this._qh !== undefined || (this._flushHooks !== undefined && this._flushHooks.size > 0)) {
      flushScopeNow(this);
    }
  }

  dispose(): void {
    if (this._disposed) return;
    this._disposed = true;
    this._batchDepth = -(1 << 29);
    this._qh = this._qt = undefined;
    this._schedPending = false;
    this._owner = undefined;
    this._flushHooks?.clear();
    this._flushHooks = undefined;

    let firstErr: unknown = NO_ERR;
    const cleanups = this._cleanups;
    this._cleanups = undefined;
    if (cleanups) {
      for (const fn of Array.from(cleanups)) {
        try {
          fn();
        } catch (err) {
          if (firstErr === NO_ERR) firstErr = err;
        }
      }
    }
    while (this._eh) {
      const eff = this._eh;
      unlinkEffect(this, eff);
      if (!(eff.flags & F_DISPOSED)) {
        eff.flags |= F_DISPOSED;
        eff._f = noop;
        try {
          unlinkSub(eff._d);
        } catch (err) {
          if (firstErr === NO_ERR) firstErr = err;
        }
      }
    }
    this._keyed?.clear();
    this._keyed = undefined;
    this._hydrated?.clear();
    this._hydrated = undefined;
    this._inst = undefined;
    this._draft = undefined;
    if (firstErr !== NO_ERR) throw firstErr;
  }
}

/* @__NO_SIDE_EFFECTS__ */
export function createScope(options?: ScopeOptions): ReactiveScope {
  return new ScopeImpl(options);
}

/** Create an isolated scope whose lifetime is bounded by its parent. */
export function createChildScope(parent: ReactiveScope, options?: ScopeOptions): ReactiveScope {
  if (parent.disposed) throw new Error('Parent scope disposed');
  const child = new ScopeImpl({
    mode: options?.mode ?? parent.mode,
    scheduler: options?.scheduler,
  });
  if (options?.scheduler === undefined) {
    child._sched = (parent as ScopeImpl)._sched;
  }
  const detach = registerScopeCleanup(parent as ScopeImpl, () => child.dispose());
  registerScopeCleanup(child, detach);
  return child;
}

const _defaultScope = /* @__PURE__ */ new ScopeImpl();
export const defaultScope: ReactiveScope = _defaultScope;

/* @__NO_SIDE_EFFECTS__ */
export function atom<T>(initial: T, options?: AtomOptions<T> & { scope?: ReactiveScope }): Atom<T> {
  return ((options?.scope as ScopeImpl | undefined) ?? _defaultScope).atom(initial, options);
}

/* @__NO_SIDE_EFFECTS__ */
export function computed<T>(
  fn: (prev?: T) => T,
  options?: ComputedOptions<T> & { scope?: ReactiveScope },
): Computed<T> {
  return ((options?.scope as ScopeImpl | undefined) ?? _defaultScope).computed(fn, options);
}

export function subscribe<T>(
  sig: ReadableSignal<T>,
  listener: Subscriber<T>,
  scope?: ReactiveScope,
): Unsubscribe {
  return scope ? scope.subscribe(sig, listener) : subscribeSignal(_defaultScope, sig, listener);
}

export function effect(fn: EffectFn, options?: EffectOptions): Unsubscribe;
export function effect<T>(
  compute: (prev: T | undefined) => T,
  apply: (value: T, prev: T | undefined) => CleanupFn | void,
  options?: SplitEffectOptions<T> & EffectOptions,
): Unsubscribe;
export function effect<T>(
  fnOrCompute: EffectFn | ((prev: T | undefined) => T),
  applyOrOptions?: ((value: T, prev: T | undefined) => CleanupFn | void) | EffectOptions,
  options?: SplitEffectOptions<T> & EffectOptions,
): Unsubscribe {
  if (typeof applyOrOptions === 'function') {
    return createSplitEffect(
      (options?.scope as ScopeImpl | undefined) ?? _defaultScope,
      fnOrCompute as (prev: T | undefined) => T,
      applyOrOptions,
      options,
    );
  }
  return createEffect(
    (applyOrOptions?.scope as ScopeImpl | undefined) ?? _defaultScope,
    fnOrCompute as EffectFn,
  );
}

export function watch<T>(
  source: ReadableSignal<T>,
  callback: WatchCallback<T>,
  options?: WatchOptions<T> & EffectOptions,
): Unsubscribe {
  return createWatch(
    (options?.scope as ScopeImpl | undefined) ?? _defaultScope,
    source,
    callback,
    options,
  );
}

export function batch<R>(fn: () => R, scope?: ReactiveScope): R {
  return runBatch((scope as ScopeImpl | undefined) ?? _defaultScope, fn);
}

export function untracked<R>(fn: () => R, scope?: ReactiveScope): R {
  return runUntracked(
    scope !== undefined ? (scope as ScopeImpl) : (_syncEvalScope ?? _defaultScope),
    fn,
  );
}

export function onWatched(sig: ReadableSignal<any>, listener: WatchedHook): Unsubscribe {
  const dep = resolveDepNode(sig);
  return dep !== undefined ? addHook(dep, listener, 0) : noop;
}

export function onUnwatched(sig: ReadableSignal<any>, listener: UnwatchedHook): Unsubscribe {
  const dep = resolveDepNode(sig);
  return dep !== undefined ? addHook(dep, listener, 1) : noop;
}
