import type {
  BenchScope,
  CandidateModule,
  ObjectStoreHandle,
  ReadableSignal,
  WritableSignal,
} from '../contract.ts';

// ============================================================================
// Candidate A: Ultra-Lean Monomorphic Scoped Push-Pull Core + AtomMap + Optics
// - Zero module-level mutable globals (all state on ReactiveScope instance)
// - Monomorphic AtomNode / ComputedNode / SubNode with identical link layout
// - Alien-signals-class stackless iterative propagate / checkDirty / link reuse
// - Cycle detection, exception-safe flush, undefined-safe equality, SSR mode
// - Lazy AtomMap Fine-Grained ObjectStore + Type-Safe Optics (focus)
// ============================================================================

const F_NONE = 0;
const F_MUTABLE = 1 << 0;
const F_WATCHING = 1 << 1;
const F_RECURSED_CHECK = 1 << 2;
const F_RECURSED = 1 << 3;
const F_DIRTY = 1 << 4;
const F_PENDING = 1 << 5;
const F_COMPUTED = 1 << 6;
const F_HAS_VALUE = 1 << 7;
const F_HAS_HOOKS = 1 << 8;
const F_DISPOSED = 1 << 9;
const F_ERROR = 1 << 10;

const F_CHECK_MASK = F_DIRTY | F_PENDING | F_RECURSED_CHECK;
const F_PRESERVE_MASK = F_COMPUTED | F_HAS_VALUE | F_HAS_HOOKS;

const noop = (): void => {};
const UNSET_KEY: unique symbol = Symbol();

interface Link {
  version: number;
  dep: ReactiveNode;
  sub: ReactiveNode;
  prevDep: Link | undefined;
  nextDep: Link | undefined;
  prevSub: Link | undefined;
  nextSub: Link | undefined;
}

interface StackNode<T> {
  value: T;
  prev: StackNode<T> | undefined;
}

interface HookPair {
  onWatched: (() => void) | undefined;
  onUnwatched: (() => void) | undefined;
}

interface ReactiveNode {
  deps: Link | undefined;
  depsTail: Link | undefined;
  subs: Link | undefined;
  subsTail: Link | undefined;
  flags: number;
  _scope: ReactiveScope;
}

export interface AtomOptions<T> {
  equals?: (a: T, b: T) => boolean;
  key?: string;
  onWatched?: () => void;
  onUnwatched?: () => void;
}

export interface ComputedOptions<T> {
  equals?: (a: T, b: T) => boolean;
  onWatched?: () => void;
  onUnwatched?: () => void;
}

// ============================================================================
// Graph Primitives (Non-Recursive, Zero Steady-State Allocations)
// ============================================================================

function fireHook(dep: ReactiveNode, isWatched: boolean): void {
  const scope = dep._scope;
  const pair = scope._hooks?.get(dep);
  const fn = isWatched ? pair?.onWatched : pair?.onUnwatched;
  if (fn === undefined) return;
  const prevSub = scope._sub;
  scope._sub = undefined;
  try {
    fn();
  } finally {
    scope._sub = prevSub;
  }
}

function link(dep: ReactiveNode, sub: ReactiveNode, version: number): void {
  const prevDep = sub.depsTail;
  if (prevDep !== undefined && prevDep.dep === dep) {
    return;
  }
  const nextDep = prevDep !== undefined ? prevDep.nextDep : sub.deps;
  if (nextDep !== undefined && nextDep.dep === dep) {
    nextDep.version = version;
    sub.depsTail = nextDep;
    return;
  }
  const prevSub = dep.subsTail;
  if (
    prevSub !== undefined &&
    prevSub.version === version &&
    prevSub.sub === sub
  ) {
    return;
  }
  const newLink: Link = {
    version,
    dep,
    sub,
    prevDep,
    nextDep,
    prevSub,
    nextSub: undefined,
  };
  sub.depsTail = dep.subsTail = newLink;
  if (nextDep !== undefined) nextDep.prevDep = newLink;
  if (prevDep !== undefined) prevDep.nextDep = newLink;
  else sub.deps = newLink;
  if (prevSub !== undefined) {
    prevSub.nextSub = newLink;
  } else {
    dep.subs = newLink;
    if ((dep.flags & F_HAS_HOOKS) !== 0) fireHook(dep, true);
  }
}

function unlink(l: Link, sub: ReactiveNode): Link | undefined {
  const dep = l.dep;
  const prevDep = l.prevDep;
  const nextDep = l.nextDep;
  const nextSub = l.nextSub;
  const prevSub = l.prevSub;
  if (nextDep !== undefined) nextDep.prevDep = prevDep;
  else sub.depsTail = prevDep;
  if (prevDep !== undefined) prevDep.nextDep = nextDep;
  else sub.deps = nextDep;
  if (nextSub !== undefined) nextSub.prevSub = prevSub;
  else dep.subsTail = prevSub;
  if (prevSub !== undefined) {
    prevSub.nextSub = nextSub;
  } else if ((dep.subs = nextSub) === undefined) {
    unwatched(dep);
  }
  return nextDep;
}

function purgeDeps(sub: ReactiveNode): void {
  const depsTail = sub.depsTail;
  let dep = depsTail !== undefined ? depsTail.nextDep : sub.deps;
  while (dep !== undefined) {
    dep = unlink(dep, sub);
  }
}

function unwatched(dep: ReactiveNode): void {
  const flags = dep.flags;
  if ((flags & F_COMPUTED) !== 0 && dep.deps !== undefined) {
    dep.depsTail = undefined;
    dep.flags = (flags & F_PRESERVE_MASK) | F_MUTABLE | F_DIRTY;
    purgeDeps(dep);
  }
  if ((flags & F_HAS_HOOKS) !== 0) fireHook(dep, false);
}

function markErrorDownstream(firstSub: Link | undefined): void {
  if (firstSub === undefined) return;
  const stack: Link[] = [firstSub];
  while (stack.length > 0) {
    let l: Link | undefined = stack.pop();
    while (l !== undefined) {
      const sub = l.sub;
      const flags = sub.flags;
      if (
        (flags & (F_COMPUTED | F_ERROR)) === F_COMPUTED &&
        (flags & (F_DIRTY | F_PENDING)) !== 0
      ) {
        sub.flags = flags | F_ERROR;
        if (sub.subs !== undefined) stack.push(sub.subs);
      }
      l = l.nextSub;
    }
  }
}

function isValidLink(checkLink: Link, sub: ReactiveNode): boolean {
  let curr = sub.depsTail;
  while (curr !== undefined) {
    if (curr === checkLink) return true;
    curr = curr.prevDep;
  }
  return false;
}

function propagate(scope: ReactiveScope, l: Link): void {
  let next = l.nextSub;
  const stack = scope._stk;
  const queue = scope._q;
  let qLen = scope._qLen;
  let sp = 0;

  top: do {
    const sub = l.sub;
    let flags = sub.flags;

    if ((flags & (F_RECURSED_CHECK | F_RECURSED | F_DIRTY | F_PENDING)) === 0) {
      sub.flags = flags | F_PENDING;
    } else if ((flags & (F_RECURSED_CHECK | F_RECURSED)) === 0) {
      if ((flags & F_ERROR) !== 0) {
        sub.flags = flags & ~F_ERROR;
        flags &= F_MUTABLE;
      } else {
        flags = F_NONE;
      }
    } else if ((flags & F_RECURSED_CHECK) === 0) {
      sub.flags = (flags & ~F_RECURSED) | F_PENDING;
    } else if ((flags & (F_DIRTY | F_PENDING)) === 0 && isValidLink(l, sub)) {
      sub.flags = flags | (F_RECURSED | F_PENDING);
      flags &= F_MUTABLE;
    } else {
      flags = F_NONE;
    }

    if ((flags & F_WATCHING) !== 0) {
      queue[qLen++] = sub as SubNode<any>;
      sub.flags &= ~F_WATCHING;
    }

    if ((flags & F_MUTABLE) !== 0) {
      const subSubs = sub.subs;
      if (subSubs !== undefined) {
        const nextSub = (l = subSubs).nextSub;
        if (nextSub !== undefined) {
          if (next !== undefined) stack[sp++] = next;
          next = nextSub;
        }
        continue;
      }
    }

    if ((l = next!) !== undefined) {
      next = l.nextSub;
      continue;
    }

    while (sp > 0) {
      l = stack[--sp]!;
      stack[sp] = undefined;
      next = l.nextSub;
      continue top;
    }

    break;
  } while (true);

  scope._qLen = qLen;
}

function shallowPropagate(scope: ReactiveScope, l: Link): void {
  do {
    const sub = l.sub;
    const flags = sub.flags;
    if ((flags & (F_PENDING | F_DIRTY)) === F_PENDING) {
      sub.flags = flags | F_DIRTY;
      if ((flags & (F_WATCHING | F_RECURSED_CHECK)) === F_WATCHING) {
        scope._q[scope._qLen++] = sub as SubNode<any>;
        sub.flags &= ~F_WATCHING;
      }
    }
  } while ((l = l.nextSub!) !== undefined);
}

function checkDirty(scope: ReactiveScope, l: Link, sub: ReactiveNode): boolean {
  let stack: StackNode<Link> | undefined;
  let checkDepth = 0;
  let dirty = false;

  top: do {
    const dep = l.dep;
    const flags = dep.flags;

    if ((sub.flags & F_DIRTY) !== 0) {
      dirty = true;
    } else if ((flags & F_CHECK_MASK) !== 0) {
      if ((flags & F_RECURSED_CHECK) !== 0) {
        throw new Error('Cycle detected in computed signal');
      }
      if ((flags & F_DIRTY) !== 0) {
        if ((dep as ComputedNode<any>)._update()) {
          const subs = dep.subs!;
          if (subs.nextSub !== undefined) shallowPropagate(scope, subs);
          dirty = true;
        }
      } else {
        if (l.nextSub !== undefined || l.prevSub !== undefined) {
          stack = { value: l, prev: stack };
        }
        l = dep.deps!;
        sub = dep;
        ++checkDepth;
        continue;
      }
    }

    if (!dirty) {
      const nextDep = l.nextDep;
      if (nextDep !== undefined) {
        l = nextDep;
        continue;
      }
    }

    while (checkDepth--) {
      const firstSub = sub.subs!;
      const hasMultipleSubs = firstSub.nextSub !== undefined;
      if (hasMultipleSubs) {
        l = stack!.value;
        stack = stack!.prev;
      } else {
        l = firstSub;
      }
      if (dirty) {
        if ((sub as ComputedNode<any>)._update()) {
          if (hasMultipleSubs) shallowPropagate(scope, firstSub);
          sub = l.sub;
          continue;
        }
        dirty = false;
      } else {
        sub.flags &= ~F_PENDING;
      }
      sub = l.sub;
      const nextDep = l.nextDep;
      if (nextDep !== undefined) {
        l = nextDep;
        continue top;
      }
    }

    return dirty;
  } while (true);
}

function endBatch(scope: ReactiveScope): void {
  if (--scope._bat === 0 && !scope._fl && scope._qLen > 0) {
    scope._flush();
  }
}

// ============================================================================
// Monomorphic Reactive Nodes (Identical Shared Field Order for V8 IC)
// ============================================================================

export class AtomNode<T> implements ReactiveNode, WritableSignal<T> {
  declare deps: Link | undefined;
  declare depsTail: Link | undefined;
  declare subs: Link | undefined;
  declare subsTail: Link | undefined;
  declare flags: number;
  declare _scope: ReactiveScope;
  declare _val: T;
  declare _eq: ((a: T, b: T) => boolean) | undefined;

  constructor(
    scope: ReactiveScope,
    initial: T,
    equals: ((a: T, b: T) => boolean) | undefined,
    hasHooks: boolean,
  ) {
    this.deps = undefined;
    this.depsTail = undefined;
    this.subs = undefined;
    this.subsTail = undefined;
    this.flags = F_MUTABLE | F_HAS_VALUE | (hasHooks ? F_HAS_HOOKS : F_NONE);
    this._scope = scope;
    this._val = initial;
    this._eq = equals;
  }

  get(): T {
    const scope = this._scope;
    const sub = scope._sub;
    if (sub !== undefined) link(this, sub, scope._cyc);
    return this._val;
  }

  set(next: T | ((prev: T) => T)): void {
    this._set(
      typeof next === 'function' ? (next as (prev: T) => T)(this._val) : next,
    );
  }

  _set(nextValue: T): void {
    const oldValue = this._val;
    const eq = this._eq;
    if (
      eq === undefined
        ? Object.is(oldValue, nextValue)
        : eq(oldValue, nextValue)
    ) {
      return;
    }
    this._val = nextValue;
    const subs = this.subs;
    if (subs !== undefined) {
      const scope = this._scope;
      if (
        subs.nextSub === undefined &&
        subs.sub.flags === F_WATCHING &&
        scope._bat === 0 &&
        !scope._fl
      ) {
        scope._runSingle(subs.sub as SubNode<T>, nextValue);
        return;
      }
      propagate(scope, subs);
      shallowPropagate(scope, subs);
      if (scope._bat === 0 && !scope._fl && scope._qLen > 0) {
        scope._flush();
      }
    }
  }
}

export class ComputedNode<T> implements ReactiveNode, ReadableSignal<T> {
  declare deps: Link | undefined;
  declare depsTail: Link | undefined;
  declare subs: Link | undefined;
  declare subsTail: Link | undefined;
  declare flags: number;
  declare _scope: ReactiveScope;
  declare _val: T;
  declare _fn: (prev?: T) => T;
  declare _eq: ((a: T, b: T) => boolean) | undefined;

  constructor(
    scope: ReactiveScope,
    fn: (prev?: T) => T,
    equals: ((a: T, b: T) => boolean) | undefined,
    hasHooks: boolean,
  ) {
    this.deps = undefined;
    this.depsTail = undefined;
    this.subs = undefined;
    this.subsTail = undefined;
    this.flags =
      F_MUTABLE | F_COMPUTED | F_DIRTY | (hasHooks ? F_HAS_HOOKS : F_NONE);
    this._scope = scope;
    this._val = undefined as unknown as T;
    this._fn = fn;
    this._eq = equals;
  }

  get(): T {
    const flags = this.flags;
    const scope = this._scope;
    if ((flags & F_CHECK_MASK) !== 0) this._refresh(flags, scope);
    const activeSub = scope._sub;
    if (activeSub !== undefined) link(this, activeSub, scope._cyc);
    return this._val;
  }

  _pull(): T {
    const flags = this.flags;
    if ((flags & F_CHECK_MASK) !== 0) this._refresh(flags, this._scope);
    return this._val;
  }

  _refresh(flags: number, scope: ReactiveScope): void {
    if ((flags & F_RECURSED_CHECK) !== 0) {
      throw new Error('Cycle detected in computed signal');
    }
    if ((flags & F_DIRTY) !== 0 || checkDirty(scope, this.deps!, this)) {
      if (this._update()) {
        const subs = this.subs;
        if (subs !== undefined) shallowPropagate(scope, subs);
      }
    } else {
      this.flags &= ~F_PENDING;
    }
  }

  _update(): boolean {
    const scope = this._scope;
    const prevSub = scope._sub;
    scope._sub = this;
    ++scope._cyc;
    this.depsTail = undefined;
    const prevFlags = this.flags;
    this.flags = (prevFlags & F_PRESERVE_MASK) | F_MUTABLE | F_RECURSED_CHECK;
    let ok = false;
    try {
      const oldValue = this._val;
      const nextValue = this._fn(oldValue);
      ok = true;
      if ((prevFlags & F_HAS_VALUE) === 0) {
        this._val = nextValue;
        this.flags |= F_HAS_VALUE;
        return true;
      }
      const eq = this._eq;
      if (
        eq === undefined
          ? !Object.is(oldValue, nextValue)
          : !eq(oldValue, nextValue)
      ) {
        this._val = nextValue;
        return true;
      }
      return false;
    } finally {
      scope._sub = prevSub;
      if (ok) {
        this.flags &= ~F_RECURSED_CHECK;
        purgeDeps(this);
      } else {
        this.flags = (this.flags & ~F_RECURSED_CHECK) | F_DIRTY | F_ERROR;
        markErrorDownstream(this.subs);
      }
    }
  }
}

class SubNode<T> implements ReactiveNode {
  declare deps: Link | undefined;
  declare depsTail: Link | undefined;
  declare subs: Link | undefined;
  declare subsTail: Link | undefined;
  declare flags: number;
  declare _scope: ReactiveScope;
  declare _tgt: AtomNode<T> | ComputedNode<T>;
  declare _cb: (val: T) => void;

  constructor(
    scope: ReactiveScope,
    target: AtomNode<T> | ComputedNode<T>,
    listener: (val: T) => void,
  ) {
    this.deps = undefined;
    this.depsTail = undefined;
    this.subs = undefined;
    this.subsTail = undefined;
    this.flags = F_WATCHING;
    this._scope = scope;
    this._tgt = target;
    this._cb = listener;
  }

  _run(): void {
    const flags = this.flags;
    if ((flags & F_DISPOSED) !== 0) return;
    const target = this._tgt;
    let val: T;
    if ((flags & F_DIRTY) !== 0) {
      this.flags = F_WATCHING;
      if ((target.flags & F_COMPUTED) !== 0) {
        val = (target as ComputedNode<T>)._pull();
        if ((this.flags & F_DISPOSED) !== 0) return;
      } else {
        val = target._val;
      }
    } else if ((flags & F_PENDING) !== 0) {
      this.flags = F_WATCHING;
      const tFlags = target.flags;
      if ((tFlags & F_CHECK_MASK) === 0) return;
      if ((tFlags & (F_DIRTY | F_RECURSED_CHECK)) === 0) {
        const td = target.deps;
        if (
          td !== undefined &&
          td.nextDep === undefined &&
          (td.dep.flags & F_CHECK_MASK) === 0
        ) {
          target.flags = tFlags & ~F_PENDING;
          return;
        }
      }
      if (!checkDirty(this._scope, this.deps!, this)) return;
      if ((this.flags & F_DISPOSED) !== 0) return;
      val = target._val;
    } else {
      this.flags = F_WATCHING;
      return;
    }
    this._cb(val);
  }

  _dispose(): void {
    if ((this.flags & F_DISPOSED) !== 0) return;
    this.flags = F_DISPOSED;
    const dep = this.deps;
    if (dep !== undefined) unlink(dep, this);
  }
}

// ============================================================================
// Fine-Grained Lazy AtomMap ObjectStore (O(1) setKey, 0 CoW)
// ============================================================================

class FineGrainedObjectStore<T extends Record<string, any>>
  implements ObjectStoreHandle<T>
{
  declare _scope: ReactiveScope;
  declare _data: T;
  declare _atoms: Map<PropertyKey, AtomNode<any>>;
  declare _keys: PropertyKey[];
  declare _nodes: AtomNode<any>[];
  declare _rv: AtomNode<number>;
  declare _proxy: T | undefined;
  declare _lk: PropertyKey;
  declare _la: AtomNode<any> | undefined;

  constructor(scope: ReactiveScope, initial: T) {
    this._scope = scope;
    this._data = { ...initial };
    this._atoms = new Map();
    this._keys = [];
    this._nodes = [];
    this._rv = new AtomNode<number>(scope, 0, undefined, false);
    this._proxy = undefined;
    this._lk = UNSET_KEY;
    this._la = undefined;
  }

  _getAtom(key: PropertyKey): AtomNode<any> {
    if (key === this._lk) return this._la!;
    let atom = this._atoms.get(key);
    if (atom === undefined) {
      atom = new AtomNode<any>(
        this._scope,
        this._data[key as keyof T],
        undefined,
        false,
      );
      this._atoms.set(key, atom);
      this._keys.push(key);
      this._nodes.push(atom);
    }
    this._lk = key;
    this._la = atom;
    return atom;
  }

  _getProxy(): T {
    let proxy = this._proxy;
    if (proxy === undefined) {
      const store = this;
      proxy = new Proxy({} as T, {
        get(_t, prop) {
          return store._getAtom(prop).get();
        },
        has(_t, prop) {
          store._getAtom(prop).get();
          return prop in store._data;
        },
        ownKeys() {
          store._rv.get();
          return Reflect.ownKeys(store._data);
        },
        getOwnPropertyDescriptor(_t, prop) {
          store._rv.get();
          const d = Reflect.getOwnPropertyDescriptor(store._data, prop);
          return d !== undefined && !d.configurable
            ? { ...d, configurable: true }
            : d;
        },
      });
      this._proxy = proxy;
    }
    return proxy;
  }

  get(): T {
    this._rv.get();
    return this._data;
  }

  set(updater: (prev: T) => T): void {
    const prev = this._data;
    const next = updater(prev);
    if (Object.is(prev, next)) return;
    this._data = next;
    const rv = this._rv;
    const keys = this._keys;
    const nodes = this._nodes;
    const len = keys.length;
    if (len === 0) {
      if (rv.subs !== undefined) rv._set(rv._val + 1);
      else rv._val++;
      return;
    }
    const scope = this._scope;
    ++scope._bat;
    try {
      for (let i = len - 1; i >= 0; i--) {
        const atom = nodes[i]!;
        const key = keys[i]!;
        if (atom.subs === undefined) {
          this._atoms.delete(key);
          if (this._lk === key) {
            this._lk = UNSET_KEY;
            this._la = undefined;
          }
          const last = keys.length - 1;
          if (i !== last) {
            keys[i] = keys[last]!;
            nodes[i] = nodes[last]!;
          }
          keys.pop();
          nodes.pop();
          continue;
        }
        const nextVal = next[key as keyof T];
        if (!Object.is(atom._val, nextVal)) atom._set(nextVal);
      }
      if (rv.subs !== undefined) rv._set(rv._val + 1);
      else rv._val++;
    } finally {
      endBatch(scope);
    }
  }

  setKey<K extends keyof T>(key: K, value: T[K]): void {
    const data = this._data;
    const prev = data[key];
    if (
      Object.is(prev, value) &&
      (prev !== undefined || Object.hasOwn(data, key))
    ) {
      return;
    }
    data[key] = value;
    const atom = key === this._lk ? this._la : this._atoms.get(key);
    const rv = this._rv;
    const hasAtomSubs = atom !== undefined && atom.subs !== undefined;
    if (rv.subs === undefined) {
      rv._val++;
      if (hasAtomSubs) {
        this._lk = key;
        this._la = atom;
        atom._set(value);
      } else if (atom !== undefined) {
        atom._val = value;
      }
      return;
    }
    if (hasAtomSubs) {
      this._lk = key;
      this._la = atom;
      const scope = this._scope;
      ++scope._bat;
      try {
        atom._set(value);
        rv._set(rv._val + 1);
      } finally {
        endBatch(scope);
      }
    } else {
      if (atom !== undefined) atom._val = value;
      rv._set(rv._val + 1);
    }
  }

  subscribeField<R>(
    selector: (s: T) => R,
    listener: (val: R) => void,
  ): () => void {
    const scope = this._scope;
    if (scope._ssr) return noop;
    const proxy = this._getProxy();
    const store = this;
    const derived = new ComputedNode<R>(
      scope,
      () => {
        const res = selector(proxy);
        return (res as unknown) === proxy ? (store.get() as unknown as R) : res;
      },
      undefined,
      false,
    );
    return scope.subscribe(derived, listener);
  }
}

// ============================================================================
// Tree-Shakeable AtomMap & Type-Safe Optics (focus)
// ============================================================================

export class AtomMap<K, V> {
  declare _scope: ReactiveScope;
  declare _init: (key: K) => V;
  declare _map: Map<K, AtomNode<V>>;

  constructor(scope: ReactiveScope, createInitial: (key: K) => V) {
    this._scope = scope;
    this._init = createInitial;
    this._map = new Map();
  }

  get(key: K): AtomNode<V> {
    let entry = this._map.get(key);
    if (entry === undefined) {
      const initial = this._init(key);
      const map = this._map;
      entry = this._scope.atom(initial, {
        onUnwatched: () => {
          if (Object.is(entry!._val, initial)) map.delete(key);
        },
      }) as AtomNode<V>;
      map.set(key, entry);
    }
    return entry;
  }

  delete(key: K): boolean {
    return this._map.delete(key);
  }

  get size(): number {
    return this._map.size;
  }
}

export function createAtomMap<K, V>(
  scope: ReactiveScope,
  createInitial: (key: K) => V,
): AtomMap<K, V> {
  return new AtomMap<K, V>(scope, createInitial);
}

function getAtPath(obj: any, path: readonly string[]): any {
  let curr = obj;
  for (let i = 0; i < path.length && curr != null; i++) curr = curr[path[i]!];
  return curr;
}

function setAtPath(
  obj: any,
  path: readonly string[],
  idx: number,
  value: any,
): any {
  const key = path[idx]!;
  if (idx === path.length - 1) {
    if (obj != null && Object.is(obj[key], value)) return obj;
    return Array.isArray(obj)
      ? obj.with(Number(key), value)
      : { ...(obj ?? {}), [key]: value };
  }
  const child = obj?.[key];
  const nextChild = setAtPath(child, path, idx + 1, value);
  if (Object.is(child, nextChild)) return obj;
  return Array.isArray(obj)
    ? obj.with(Number(key), nextChild)
    : { ...(obj ?? {}), [key]: nextChild };
}

export function focus<T extends Record<string, any>, V = any>(
  root: AtomNode<T>,
  ...path: readonly string[]
): WritableSignal<V> {
  const derived = new ComputedNode<V>(
    root._scope,
    () => getAtPath(root.get(), path) as V,
    undefined,
    false,
  );
  return {
    get(): V {
      return derived.get();
    },
    set(next: V | ((prev: V) => V)): void {
      root.set((prevRoot) => {
        const currVal = getAtPath(prevRoot, path) as V;
        const resolved =
          typeof next === 'function' ? (next as (p: V) => V)(currVal) : next;
        return setAtPath(prevRoot, path, 0, resolved) as T;
      });
    },
  };
}

// ============================================================================
// ReactiveScope (Zero-Global Scoped Runtime)
// ============================================================================

export class ReactiveScope implements BenchScope {
  declare _ssr: boolean;
  declare _sub: ReactiveNode | undefined;
  declare _cyc: number;
  declare _bat: number;
  declare _fl: boolean;
  declare _q: (SubNode<any> | undefined)[];
  declare _qLen: number;
  declare _qIdx: number;
  declare _stk: (Link | undefined)[];
  declare _hooks: Map<ReactiveNode, HookPair> | undefined;
  declare _keyed: Map<string, AtomNode<any>> | undefined;
  declare _pend: Map<string, unknown> | undefined;

  constructor(options?: { mode?: 'client' | 'ssr' }) {
    this._ssr = options?.mode === 'ssr';
    this._sub = undefined;
    this._cyc = 0;
    this._bat = 0;
    this._fl = false;
    this._q = [];
    this._qLen = 0;
    this._qIdx = 0;
    this._stk = [];
    this._hooks = undefined;
    this._keyed = undefined;
    this._pend = undefined;
  }

  _regHooks(
    node: ReactiveNode,
    onWatched: (() => void) | undefined,
    onUnwatched: (() => void) | undefined,
  ): void {
    (this._hooks ??= new Map()).set(node, { onWatched, onUnwatched });
  }

  atom<T>(initial: T, options?: AtomOptions<T>): WritableSignal<T> {
    if (options === undefined) {
      return new AtomNode<T>(this, initial, undefined, false);
    }
    let initVal = initial;
    const key = options.key;
    if (key !== undefined && this._pend?.has(key)) {
      initVal = this._pend.get(key) as T;
      this._pend.delete(key);
    }
    const hasHooks =
      options.onWatched !== undefined || options.onUnwatched !== undefined;
    const node = new AtomNode<T>(this, initVal, options.equals, hasHooks);
    if (hasHooks) this._regHooks(node, options.onWatched, options.onUnwatched);
    if (key !== undefined) (this._keyed ??= new Map()).set(key, node);
    return node;
  }

  computed<T>(
    fn: (prev?: T) => T,
    options?: ComputedOptions<T>,
  ): ReadableSignal<T> {
    if (options === undefined) {
      return new ComputedNode<T>(this, fn, undefined, false);
    }
    const hasHooks =
      options.onWatched !== undefined || options.onUnwatched !== undefined;
    const node = new ComputedNode<T>(this, fn, options.equals, hasHooks);
    if (hasHooks) this._regHooks(node, options.onWatched, options.onUnwatched);
    return node;
  }

  subscribe<T>(sig: ReadableSignal<T>, listener: (val: T) => void): () => void {
    if (this._ssr) return noop;
    const target = sig as AtomNode<T> | ComputedNode<T>;
    if ((target.flags & F_COMPUTED) !== 0) {
      (target as ComputedNode<T>)._pull();
    }
    const sub = new SubNode<T>(this, target, listener);
    link(target, sub, ++this._cyc);
    return () => sub._dispose();
  }

  batch<R>(fn: () => R): R {
    ++this._bat;
    try {
      return fn();
    } finally {
      endBatch(this);
    }
  }

  createObjectStore<T extends Record<string, any>>(
    initial: T,
  ): ObjectStoreHandle<T> {
    return new FineGrainedObjectStore<T>(this, initial);
  }

  dehydrate(): Record<string, unknown> {
    const out: Record<string, unknown> = {};
    if (this._keyed !== undefined) {
      for (const [k, node] of this._keyed) out[k] = node._val;
    }
    return out;
  }

  hydrate(data: Record<string, unknown>): void {
    if (data == null) return;
    const keys = Object.keys(data);
    if (keys.length === 0) return;
    const keyed = this._keyed;
    ++this._bat;
    try {
      for (let i = 0; i < keys.length; i++) {
        const key = keys[i]!;
        const val = data[key];
        const node = keyed?.get(key);
        if (node !== undefined) node._set(val);
        else (this._pend ??= new Map()).set(key, val);
      }
    } finally {
      endBatch(this);
    }
  }

  _drain(): void {
    const queue = this._q;
    while (this._qIdx < this._qLen) {
      const sub = queue[this._qIdx]!;
      queue[this._qIdx++] = undefined;
      sub._run();
    }
  }

  _drainErr(): void {
    const queue = this._q;
    while (this._qIdx < this._qLen) {
      const sub = queue[this._qIdx]!;
      queue[this._qIdx++] = undefined;
      try {
        sub._run();
      } catch {
        if ((sub.flags & F_DISPOSED) === 0) sub.flags = F_WATCHING;
      }
    }
  }

  _runSingle<T>(sub: SubNode<T>, val: T): void {
    this._fl = true;
    const prevSub = this._sub;
    this._sub = undefined;
    try {
      sub._cb(val);
      if (this._qLen > 0) this._drain();
    } catch (err) {
      if (this._qLen > 0) this._drainErr();
      throw err;
    } finally {
      this._qIdx = 0;
      this._qLen = 0;
      this._fl = false;
      this._sub = prevSub;
    }
  }

  _flush(): void {
    this._fl = true;
    const prevSub = this._sub;
    this._sub = undefined;
    try {
      this._drain();
    } catch (err) {
      this._drainErr();
      throw err;
    } finally {
      this._qIdx = 0;
      this._qLen = 0;
      this._fl = false;
      this._sub = prevSub;
    }
  }
}

export const candidate: CandidateModule = {
  id: 'cand-a-scoped',
  name: 'Cand A: Scoped Monomorphic Push-Pull',
  architecture:
    'Zero-global ReactiveScope + monomorphic AtomNode/ComputedNode/SubNode + stackless iterative push-pull + lazy AtomMap ObjectStore + Optics',
  coreEntryFile: 'candidates/cand_a_scoped_pushpull.ts',
  capabilities: {
    ssrIsolated: true,
    exceptionSafeFlush: true,
    undefinedSetSafe: true,
    fineGrainedObjectStore: true,
    optimisticRebase: false,
    stmReadVerify: false,
    incrementalCollection: false,
    tc39Aligned: true,
  },
  createScope(options?: { mode?: 'client' | 'ssr' }): BenchScope {
    return new ReactiveScope(options);
  },
};
