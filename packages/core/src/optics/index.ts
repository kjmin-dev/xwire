import { F_WATCHING } from '../core/flags.ts';
import {
  AtomNode,
  ComputedNode,
  ScopeImpl,
  defaultScope,
  defineProp,
  registerScopeCleanup,
  resolveDepNode,
  resolveScope,
  type LiftedWritableSignal,
} from '../core/internal.ts';
import type {
  Atom,
  AtomOptions,
  EqualityFn,
  ReactiveScope,
  WritableSignal,
} from '../core/types.ts';

export type AtomMapEviction = 'unchanged' | 'unwatched' | 'none';

export interface AtomMapOptions<V = any> {
  scope?: ReactiveScope;
  eviction?: AtomMapEviction;
  equals?: EqualityFn<V>;
  ttl?: number;
  maxEntries?: number;
}

export interface AtomMap<K, V> {
  readonly size: number;
  get(key: K): Atom<V>;
  peek(key: K): Atom<V> | undefined;
  has(key: K): boolean;
  set(key: K, next: V | ((prev: V) => V)): void;
  delete(key: K): boolean;
  clear(): void;
  keys(): IterableIterator<K>;
}

type PrevDepth = [never, 0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10];

type BuiltinLeaf =
  | Date
  | RegExp
  | Error
  | Map<any, any>
  | Set<any>
  | WeakMap<any, any>
  | WeakSet<any>
  | Promise<any>
  | ArrayBuffer
  | ArrayBufferView
  | ((...args: any[]) => any);

type TupleIndices<T extends readonly any[]> = Exclude<keyof T, keyof any[]> & `${number}`;
type ParseIndex<S> = S extends `${infer N extends number}` ? N : never;
type IsTuple<T extends readonly any[]> = number extends T['length'] ? false : true;

type DeepPathNonNull<U, D extends number> = U extends BuiltinLeaf
  ? never
  : U extends readonly any[]
    ? IsTuple<U> extends true
      ? {
          [K in ParseIndex<TupleIndices<U>>]:
            | readonly [K]
            | (PrevDepth[D] extends never ? never : readonly [K, ...DeepPath<U[K], PrevDepth[D]>]);
        }[ParseIndex<TupleIndices<U>>]
      : | readonly [number]
        | (PrevDepth[D] extends never
            ? never
            : readonly [number, ...DeepPath<U[number], PrevDepth[D]>])
    : U extends object
      ? {
          [K in keyof U & (string | number)]:
            | readonly [K]
            | (PrevDepth[D] extends never ? never : readonly [K, ...DeepPath<U[K], PrevDepth[D]>]);
        }[keyof U & (string | number)]
      : never;

export type DeepPath<T, D extends number = 6> = [D] extends [never]
  ? never
  : DeepPathNonNull<NonNullable<T>, D>;

type StepNonNull<U, K extends string | number> = U extends readonly any[]
  ? K extends keyof U
    ? U[K]
    : K extends number
      ? U[number]
      : undefined
  : K extends keyof U
    ? U[K]
    : undefined;

type StepValue<T, K extends string | number> =
  | (null extends T ? undefined : never)
  | (undefined extends T ? undefined : never)
  | StepNonNull<NonNullable<T>, K>;

export type DeepValue<T, P extends readonly (string | number)[]> = P extends readonly [
  infer K extends string | number,
  ...infer Rest extends readonly (string | number)[],
]
  ? DeepValue<StepValue<T, K>, Rest>
  : T;

const UNSET = /* @__PURE__ */ Symbol();
const FOCUS_CACHE = /* @__PURE__ */ new WeakMap<
  WritableSignal<any>,
  Map<string, FocusedSignal<any, any>>
>();
const MAX_FOCUS_CACHE = 256;

function clearTimer<K, V>(m: AtomMapImpl<K, V>, key: K): void {
  const tm = m._tm;
  if (tm === undefined) return;
  const id = tm.get(key);
  if (id !== undefined) {
    clearTimeout(id);
    tm.delete(key);
  }
}

function tryEvict<K, V>(m: AtomMapImpl<K, V>, key: K, atom: AtomNode<V>): void {
  if (m._m.get(key) !== atom) return;
  if (atom.flags & F_WATCHING) return;
  if (atom._ext !== undefined && atom._ext.intents !== undefined && atom._ext.intents.length > 0) {
    return;
  }
  if (m._ev === 'unchanged') {
    const init = m._in!.get(key) as V;
    const eq = m._eq;
    const cur = atom._val;
    if (!(eq !== undefined ? eq(cur, init) : Object.is(cur, init))) return;
  }
  m._m.delete(key);
  m._in?.delete(key);
  if (m._la === atom) {
    m._lk = UNSET;
    m._la = undefined;
  }
}

function enforceMaxEntries<K, V>(m: AtomMapImpl<K, V>, skipKey: K): void {
  const mx = m._mx;
  if (mx <= 0 || m._m.size <= mx) return;
  for (const [k, a] of m._m) {
    if (Object.is(k, skipKey)) continue;
    if (a.flags & F_WATCHING) continue;
    if (a._ext !== undefined && a._ext.intents !== undefined && a._ext.intents.length > 0) {
      continue;
    }
    clearTimer(m, k);
    m._m.delete(k);
    m._in?.delete(k);
    if (m._la === a) {
      m._lk = UNSET;
      m._la = undefined;
    }
    if (m._m.size <= mx) break;
  }
}

function createMapEntry<K, V>(m: AtomMapImpl<K, V>, key: K): AtomNode<V> {
  const init = m._fn(key);
  let atom!: AtomNode<V>;
  const opts: AtomOptions<V> = {};
  if (m._eq !== undefined) opts.equals = m._eq;
  if (m._ev !== 'none') {
    if (m._ev === 'unchanged') {
      (m._in ??= new Map()).set(key, init);
    }
    if (m._tl > 0) {
      opts.onWatched = () => {
        clearTimer(m, key);
      };
      opts.onUnwatched = () => {
        clearTimer(m, key);
        const id = setTimeout(() => {
          m._tm?.delete(key);
          tryEvict(m, key, atom);
        }, m._tl);
        (id as { unref?: () => void }).unref?.();
        (m._tm ??= new Map()).set(key, id);
      };
    } else {
      opts.onUnwatched = () => {
        tryEvict(m, key, atom);
      };
    }
  }
  atom = m._sc.atom(init, opts);
  m._m.set(key, atom);
  if (m._mx > 0 && m._m.size > m._mx) enforceMaxEntries(m, key);
  return atom;
}

class AtomMapImpl<K, V> implements AtomMap<K, V> {
  declare _sc: ScopeImpl;
  declare _fn: (key: K) => V;
  declare _ev: AtomMapEviction;
  declare _eq: EqualityFn<V> | undefined;
  declare _tl: number;
  declare _mx: number;
  declare _m: Map<K, AtomNode<V>>;
  declare _in: Map<K, V> | undefined;
  declare _tm: Map<K, ReturnType<typeof setTimeout>> | undefined;
  declare _lk: K | typeof UNSET;
  declare _la: AtomNode<V> | undefined;

  constructor(sc: ScopeImpl, fn: (key: K) => V, opts?: AtomMapOptions<V>) {
    this._sc = sc;
    this._fn = fn;
    this._ev = opts?.eviction ?? 'unchanged';
    this._eq = opts?.equals;
    this._tl = opts?.ttl !== undefined && opts.ttl > 0 ? opts.ttl : 0;
    this._mx =
      opts?.maxEntries !== undefined && opts.maxEntries > 0 ? Math.floor(opts.maxEntries) : 0;
    this._m = new Map();
    this._in = undefined;
    this._tm = undefined;
    this._lk = UNSET;
    this._la = undefined;
    if (this._tl > 0) {
      registerScopeCleanup(sc, () => {
        this.clear();
      });
    }
  }

  get size(): number {
    return this._m.size;
  }

  get(key: K): Atom<V> {
    if (this._la !== undefined && this._lk === key) {
      if (this._mx > 0) {
        this._m.delete(key);
        this._m.set(key, this._la);
      }
      return this._la;
    }
    let atom = this._m.get(key);
    if (atom === undefined) {
      atom = createMapEntry(this, key);
    } else if (this._mx > 0) {
      this._m.delete(key);
      this._m.set(key, atom);
    }
    this._lk = key;
    this._la = atom;
    return atom;
  }

  peek(key: K): Atom<V> | undefined {
    if (this._la !== undefined && this._lk === key) return this._la;
    const atom = this._m.get(key);
    if (atom !== undefined) {
      this._lk = key;
      this._la = atom;
    }
    return atom;
  }

  has(key: K): boolean {
    return (this._la !== undefined && this._lk === key) || this._m.has(key);
  }

  set(key: K, next: V | ((prev: V) => V)): void {
    this.get(key).set(next);
  }

  delete(key: K): boolean {
    clearTimer(this, key);
    this._in?.delete(key);
    if (this._lk === key) {
      this._lk = UNSET;
      this._la = undefined;
    }
    return this._m.delete(key);
  }

  clear(): void {
    const tm = this._tm;
    if (tm !== undefined) {
      for (const id of tm.values()) clearTimeout(id);
      tm.clear();
    }
    this._m.clear();
    this._in?.clear();
    this._lk = UNSET;
    this._la = undefined;
  }

  keys(): IterableIterator<K> {
    return this._m.keys();
  }
}

export function createAtomMap<K, V>(
  createInitial: (key: K) => V,
  options?: AtomMapOptions<V>,
): AtomMap<K, V>;
export function createAtomMap<K, V>(
  scope: ReactiveScope,
  createInitial: (key: K) => V,
  options?: AtomMapOptions<V>,
): AtomMap<K, V>;
export function createAtomMap<K, V>(
  a: ReactiveScope | ((key: K) => V),
  b?: ((key: K) => V) | AtomMapOptions<V>,
  c?: AtomMapOptions<V>,
): AtomMap<K, V> {
  if (typeof a === 'function') {
    const opts = b as AtomMapOptions<V> | undefined;
    return new AtomMapImpl<K, V>(resolveScope(opts?.scope), a, opts);
  }
  return new AtomMapImpl<K, V>(resolveScope(a), b as (key: K) => V, c);
}

function encodePath(path: readonly (string | number)[]): string {
  let out = '';
  for (let i = 0; i < path.length; i++) {
    const seg = path[i]!;
    const str = String(seg);
    out += (typeof seg === 'number' ? '#' : '$') + str.length + ':' + str + '\0';
  }
  return out;
}

function getAt(root: unknown, path: readonly (string | number)[]): unknown {
  let cur: any = root;
  for (let i = 0; i < path.length; i++) {
    if (cur == null) return undefined;
    cur = cur[path[i]!];
  }
  return cur;
}

function setRec(cur: any, path: readonly (string | number)[], idx: number, val: unknown): any {
  const key = path[idx]!;
  const isLast = idx === path.length - 1;

  if (Array.isArray(cur)) {
    const curChild = (cur as any)[key];
    const nextChild = isLast ? val : setRec(curChild, path, idx + 1, val);
    if (Object.is(curChild, nextChild) && Object.hasOwn(cur, key)) {
      return cur;
    }
    if (typeof key === 'number' && Number.isInteger(key) && key >= 0 && key < cur.length) {
      return cur.with(key, nextChild);
    }
    const copy = cur.slice();
    (copy as any)[key] = nextChild;
    return copy;
  }

  if (cur !== null && typeof cur === 'object') {
    const curChild = cur[key];
    const nextChild = isLast ? val : setRec(curChild, path, idx + 1, val);
    if (Object.is(curChild, nextChild) && Object.hasOwn(cur, key)) {
      return cur;
    }
    const copy = Object.assign(Object.getPrototypeOf(cur) === null ? Object.create(null) : {}, cur);
    defineProp(copy, key, nextChild);
    return copy;
  }

  const nextChild = isLast ? val : setRec(undefined, path, idx + 1, val);
  if (typeof key === 'number' && Number.isInteger(key) && key >= 0) {
    const arr: unknown[] = [];
    arr[key] = nextChild;
    return arr;
  }
  const obj: Record<string | number, unknown> = {};
  defineProp(obj, key, nextChild);
  return obj;
}

function setAt<T>(root: T, path: readonly (string | number)[], val: unknown): T {
  if (path.length === 0) return val as T;
  return setRec(root, path, 0, val) as T;
}

class FocusedSignal<T extends object, V>
  extends ComputedNode<V>
  implements Atom<V>, LiftedWritableSignal<V>
{
  declare _rt: WritableSignal<T>;
  declare _p: readonly (string | number)[];

  constructor(scope: ScopeImpl, root: WritableSignal<T>, path: readonly (string | number)[]) {
    super(scope, () => getAt(root.get(), path) as V);
    this._rt = root;
    this._p = path;
  }

  set(next: V | ((prev: V) => V)): void {
    const p = this._p;
    this._rt.set((prevRoot: T) => {
      const cur = getAt(prevRoot, p) as V;
      const nextVal = typeof next === 'function' ? (next as (prev: V) => V)(cur) : next;
      return setAt(prevRoot, p, nextVal);
    });
  }

  setValue(value: V): void {
    const p = this._p;
    this._rt.set((prevRoot: T) => setAt(prevRoot, p, value));
  }

  _lift(
    updater: (prev: V) => V,
  ): { atom: AtomNode<any>; updater: (prevRoot: any) => any } | undefined {
    const p = this._p;
    const r = this._rt;
    if (r instanceof AtomNode) {
      return {
        atom: r,
        updater: (prevRoot: T): T => setAt(prevRoot, p, updater(getAt(prevRoot, p) as V)),
      };
    }
    const liftedR = r as LiftedWritableSignal<T>;
    if (typeof liftedR._liftField === 'function' && p.length > 0) {
      const fieldAtom = liftedR._liftField(p[0]!);
      if (p.length === 1) return { atom: fieldAtom, updater };
      const rest = p.slice(1);
      return {
        atom: fieldAtom,
        updater: (prevField: any): any =>
          setAt(prevField, rest, updater(getAt(prevField, rest) as V)),
      };
    }
    return liftedR._lift?.((prevRoot: T): T =>
      setAt(prevRoot, p, updater(getAt(prevRoot, p) as V)),
    );
  }

  _rootSignal(): WritableSignal<any> {
    const r = this._rt as LiftedWritableSignal<T>;
    return typeof r._rootSignal === 'function' ? r._rootSignal() : r;
  }

  _readFromRoot(rootVal: unknown): V {
    const r = this._rt as LiftedWritableSignal<T>;
    const parentVal = typeof r._readFromRoot === 'function' ? r._readFromRoot(rootVal) : rootVal;
    return getAt(parentVal, this._p) as V;
  }
}

export function focus<T extends object, const P extends DeepPath<T>>(
  root: WritableSignal<T>,
  ...path: P
): Atom<DeepValue<T, P>>;
export function focus<T extends object, V = unknown>(
  root: WritableSignal<T>,
  ...path: readonly (string | number)[]
): Atom<V>;
export function focus<T extends object, V = unknown>(
  root: WritableSignal<T>,
  ...path: readonly (string | number)[]
): Atom<V> {
  const key = encodePath(path);
  let cache = FOCUS_CACHE.get(root);
  if (cache !== undefined) {
    const hit = cache.get(key);
    if (hit !== undefined) return hit as FocusedSignal<T, V>;
  } else {
    cache = new Map();
    FOCUS_CACHE.set(root, cache);
  }

  if (cache.size >= MAX_FOCUS_CACHE) {
    for (const [ck, cs] of cache) {
      if (!(cs.flags & F_WATCHING)) {
        cache.delete(ck);
        if (cache.size < MAX_FOCUS_CACHE) break;
      }
    }
  }

  const dep = resolveDepNode(root);
  const sc = dep !== undefined ? dep._scope : (defaultScope as ScopeImpl);
  const sig = new FocusedSignal<T, V>(sc, root, path);
  cache.set(key, sig);
  return sig;
}
