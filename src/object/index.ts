import { F_WATCHING } from '../core/flags.ts';
import {
  AtomNode,
  ScopeImpl,
  emitAtom,
  ensureAtomExt,
  flushScope,
  propagate,
  resolveScope,
  type DraftStoreTarget,
} from '../core/internal.ts';
import type { Atom, EqualityFn, ReactiveScope, Subscriber, Unsubscribe } from '../core/types.ts';

export interface SubscribeFieldOptions<R> {
  equals?: EqualityFn<R>;
}

export interface ObjectStore<T extends Record<string, any>> extends Atom<T> {
  get(): T;
  set(next: T | ((prev: T) => T)): void;
  setValue(value: T): void;
  setKey<K extends keyof T>(key: K, value: T[K]): void;
  field<K extends keyof T>(key: K): Atom<T[K]>;
  subscribeField<R>(
    selector: (state: T) => R,
    listener: Subscriber<R>,
    options?: SubscribeFieldOptions<R>,
  ): Unsubscribe;
  subscribe(listener: Subscriber<T>): Unsubscribe;
}

const UNSET = /* @__PURE__ */ Symbol();
const EMPTY_TARGET = /* @__PURE__ */ Object.create(null);

function normKey(key: PropertyKey): string | symbol {
  return typeof key === 'string' || typeof key === 'symbol' ? key : String(key);
}

function writeProp(obj: Record<PropertyKey, any>, key: string | symbol, val: unknown): void {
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

function swapRemoveAt<T extends Record<string, any>>(s: ObjectStoreImpl<T>, idx: number): void {
  const key = s._ks[idx]!;
  const atom = s._as[idx]!;
  const last = s._ks.length - 1;
  if (idx !== last) {
    const lk = s._ks[last]!;
    const la = s._as[last]!;
    s._ks[idx] = lk;
    s._as[idx] = la;
    s._ki.set(lk, idx);
  }
  s._ks.pop();
  s._as.pop();
  s._ki.delete(key);
  if (s._la === atom) {
    s._lk = UNSET;
    s._la = undefined;
  }
}

function pruneKey<T extends Record<string, any>>(
  s: ObjectStoreImpl<T>,
  key: string | symbol,
  atom: AtomNode<any>,
): void {
  if (s._pin !== undefined && s._pin.has(key)) return;
  if (atom.flags & F_WATCHING) return;
  if (atom._ext !== undefined && atom._ext.intents !== undefined && atom._ext.intents.length > 0) {
    return;
  }
  const idx = s._ki.get(key);
  if (idx === undefined || s._as[idx] !== atom) return;
  swapRemoveAt(s, idx);
}

function ensureKeyAtom<T extends Record<string, any>>(
  s: ObjectStoreImpl<T>,
  key: string | symbol,
  pin: boolean,
): AtomNode<any> {
  if (pin) (s._pin ??= new Set()).add(key);
  if (s._la !== undefined && s._lk === key) return s._la;
  const idx = s._ki.get(key);
  if (idx !== undefined) {
    const atom = s._as[idx]!;
    s._lk = key;
    s._la = atom;
    return atom;
  }
  const i = s._ks.length;
  let atom!: AtomNode<any>;
  atom = s._sc.atom((s._d as any)[key], {
    onUnwatched: () => {
      pruneKey(s, key, atom);
    },
  });
  s._ks.push(key);
  s._as.push(atom);
  s._ki.set(key, i);
  s._lk = key;
  s._la = atom;
  return atom;
}

function bumpRoot<T extends Record<string, any>>(s: ObjectStoreImpl<T>): void {
  const rv = s._rv;
  if (rv._subs !== undefined) {
    emitAtom(rv, rv._val + 1);
  } else {
    rv._val++;
    rv._version++;
  }
}

function syncFieldChange<T extends Record<string, any>>(
  s: ObjectStoreImpl<T>,
  key: string | symbol,
  atom: AtomNode<any>,
  nextEff: unknown,
): void {
  if (s._sy) return;
  if (s._sh) {
    s._d = { ...s._d };
    s._sh = false;
  }
  writeProp(s._d, key, nextEff);
  const rv = s._rv;
  rv._val++;
  rv._version++;
  if (rv._subs !== undefined) {
    const sc = s._sc;
    propagate(rv, rv._subs, sc);
    if (atom._subs === undefined && sc._batchDepth === 0 && sc._qh !== undefined) {
      atom._val = nextEff;
      flushScope(sc);
    }
  }
}

function getSelectorProxy<T extends Record<string, any>>(s: ObjectStoreImpl<T>): T {
  let px = s._px;
  if (px === undefined) {
    px = new Proxy(EMPTY_TARGET as T, {
      get(_t, prop) {
        if (s._sc._sub !== undefined) {
          return ensureKeyAtom(s, prop, false).get();
        }
        const idx = s._ki.get(prop);
        if (idx !== undefined) return s._as[idx]!.get();
        return (s._d as any)[prop];
      },
      has(_t, prop) {
        if (s._sc._sub !== undefined) {
          ensureKeyAtom(s, prop, false).get();
        }
        return prop in s._d;
      },
      ownKeys() {
        s._rv.get();
        return Reflect.ownKeys(s._d);
      },
      getOwnPropertyDescriptor(_t, prop) {
        if (s._sc._sub !== undefined) {
          ensureKeyAtom(s, prop, false).get();
        }
        const desc = Reflect.getOwnPropertyDescriptor(s._d, prop);
        if (desc === undefined) return undefined;
        return { ...desc, configurable: true };
      },
    });
    s._px = px;
  }
  return px;
}

function hasActiveIntents<T extends Record<string, any>>(s: ObjectStoreImpl<T>): boolean {
  const as = s._as;
  for (let i = 0; i < as.length; i++) {
    const ext = as[i]!._ext;
    if (ext !== undefined && ext.intents !== undefined && ext.intents.length > 0) {
      return true;
    }
  }
  return false;
}

function readCommittedSnapshot<T extends Record<string, any>>(s: ObjectStoreImpl<T>): T {
  if (!hasActiveIntents(s)) {
    s._sh = true;
    return s._d;
  }
  const copy = { ...s._d } as Record<PropertyKey, unknown>;
  const ks = s._ks;
  const as = s._as;
  for (let i = 0; i < as.length; i++) {
    const a = as[i]!;
    const ext = a._ext;
    if (ext !== undefined && ext.intents !== undefined && ext.intents.length > 0) {
      writeProp(copy, ks[i]!, ext.baseVal);
    }
  }
  return copy as T;
}

function applyFullSet<T extends Record<string, any>>(s: ObjectStoreImpl<T>, next: T): void {
  const prev = s._d;
  if (Object.is(prev, next)) return;
  const onSW = s._sc._inst?.onStoreWrite;
  const prevSnap = onSW !== undefined ? readCommittedSnapshot(s) : undefined;
  s._d = next;
  s._sh = true;
  s._cv++;

  const len = s._ks.length;
  if (len === 0) {
    if (onSW !== undefined) {
      s._sc.batch(() => {
        bumpRoot(s);
        onSW(s, prevSnap, next);
      });
      return;
    }
    bumpRoot(s);
    return;
  }

  s._sc.batch(() => {
    s._sy = true;
    try {
      for (let i = s._ks.length - 1; i >= 0; i--) {
        const k = s._ks[i]!;
        const a = s._as[i]!;
        if (
          !(a.flags & F_WATCHING) &&
          (s._pin === undefined || !s._pin.has(k)) &&
          (a._ext === undefined || a._ext.intents === undefined || a._ext.intents.length === 0)
        ) {
          swapRemoveAt(s, i);
          continue;
        }
        const nextVal = (next as any)[k];
        const prevVer = a._version;
        a.setValue(nextVal);
        if (a._version === prevVer && Object.hasOwn(prev, k) !== Object.hasOwn(next, k)) {
          emitAtom(a, a._val);
        }
        if (a._ext !== undefined && !Object.is((s._d as any)[k], a._val)) {
          if (s._sh) {
            s._d = { ...s._d };
            s._sh = false;
          }
          writeProp(s._d, k, a._val);
        }
      }
    } finally {
      s._sy = false;
    }
    bumpRoot(s);
    if (onSW !== undefined) onSW(s, prevSnap, next);
  });
}

class ObjectStoreImpl<T extends Record<string, any>>
  implements ObjectStore<T>, DraftStoreTarget<T>
{
  declare _sc: ScopeImpl;
  declare _d: T;
  declare _sh: boolean;
  declare _rv: AtomNode<number>;
  declare _cv: number;
  declare _ks: (string | symbol)[];
  declare _as: AtomNode<any>[];
  declare _ki: Map<string | symbol, number>;
  declare _pin: Set<string | symbol> | undefined;
  declare _lk: string | symbol | typeof UNSET;
  declare _la: AtomNode<any> | undefined;
  declare _px: T | undefined;
  declare _sy: boolean;

  constructor(sc: ScopeImpl, initial: T) {
    this._sc = sc;
    this._d = initial;
    this._sh = true;
    this._rv = sc.atom(0);
    this._cv = 0;
    this._ks = [];
    this._as = [];
    this._ki = new Map();
    this._pin = undefined;
    this._lk = UNSET;
    this._la = undefined;
    this._px = undefined;
    this._sy = false;
  }

  get _dep(): AtomNode<number> {
    return this._rv;
  }

  _draftRead(base: 'committed' | 'effective'): T {
    if (base === 'committed') return readCommittedSnapshot(this);
    this._sh = true;
    return this._d;
  }

  _draftVersion(base: 'committed' | 'effective'): number {
    return base === 'effective' ? this._rv._version : this._cv;
  }

  _draftCommit(next: T): void {
    applyFullSet(this, next);
  }

  get(): T {
    const d = this._sc._draft;
    if (d !== undefined) return d.readStore(this);
    this._rv.get();
    this._sh = true;
    return this._d;
  }

  set(next: T | ((prev: T) => T)): void {
    const d = this._sc._draft;
    if (d !== undefined) {
      d.writeStore(this, next);
      return;
    }
    const val = typeof next === 'function' ? next(this._d) : next;
    applyFullSet(this, val);
  }

  setValue(value: T): void {
    const d = this._sc._draft;
    if (d !== undefined) {
      d.writeStore(this, value, true);
      return;
    }
    applyFullSet(this, value);
  }

  setKey<K extends keyof T>(key: K, value: T[K]): void {
    const d = this._sc._draft;
    if (d !== undefined) {
      const dk = normKey(key);
      d.writeStore(this, (prev) => {
        if (Object.hasOwn(prev, dk) && Object.is((prev as any)[dk], value)) return prev;
        const copy = { ...prev } as Record<PropertyKey, unknown>;
        writeProp(copy, dk, value);
        return copy as T;
      });
      return;
    }
    const k = normKey(key);
    let atom: AtomNode<any> | undefined;
    if (this._la !== undefined && this._lk === k) {
      atom = this._la;
    } else {
      const idx = this._ki.get(k);
      if (idx !== undefined) {
        atom = this._as[idx]!;
        this._lk = k;
        this._la = atom;
      }
    }

    if (atom !== undefined && atom._ext !== undefined && atom._ext.onValueChange !== undefined) {
      const hadKey = Object.hasOwn(this._d, k);
      atom.setValue(value);
      if (!hadKey && value === undefined && !Object.hasOwn(this._d, k)) {
        const onSW = this._sc._inst?.onStoreWrite;
        const prevSnap = onSW !== undefined ? readCommittedSnapshot(this) : undefined;
        if (this._sh) {
          this._d = { ...this._d };
          this._sh = false;
        }
        writeProp(this._d, k, undefined);
        this._cv++;
        const nextSnap = onSW !== undefined ? readCommittedSnapshot(this) : undefined;
        this._sc.batch(() => {
          emitAtom(atom, atom._val);
          bumpRoot(this);
          if (onSW !== undefined) onSW(this, prevSnap, nextSnap);
        });
      }
      return;
    }

    const prev = (this._d as any)[k];
    const hadKey = Object.hasOwn(this._d, k);
    if (Object.is(prev, value) && hadKey) return;
    const onSW = this._sc._inst?.onStoreWrite;
    const prevSnap = onSW !== undefined ? readCommittedSnapshot(this) : undefined;
    if (this._sh) {
      this._d = { ...this._d };
      this._sh = false;
    }
    writeProp(this._d, k, value);
    this._cv++;
    const nextSnap = onSW !== undefined ? readCommittedSnapshot(this) : undefined;

    if (atom !== undefined) {
      const rv = this._rv;
      const notifyPresence = !hadKey && Object.is(atom._val, value);
      if (rv._subs !== undefined || onSW !== undefined) {
        this._sc.batch(() => {
          if (notifyPresence) emitAtom(atom, value);
          else atom.setValue(value);
          if (rv._subs !== undefined) {
            emitAtom(rv, rv._val + 1);
          } else {
            rv._val++;
            rv._version++;
          }
          if (onSW !== undefined) onSW(this, prevSnap, nextSnap);
        });
      } else {
        rv._val++;
        rv._version++;
        if (notifyPresence) emitAtom(atom, value);
        else atom.setValue(value);
      }
      return;
    }

    if (onSW !== undefined) {
      this._sc.batch(() => {
        bumpRoot(this);
        onSW(this, prevSnap, nextSnap);
      });
      return;
    }
    bumpRoot(this);
  }

  field<K extends keyof T>(key: K): Atom<T[K]> {
    const k = normKey(key);
    const atom = ensureKeyAtom(this, k, true) as AtomNode<T[K]>;
    const ext = ensureAtomExt(atom);
    if (ext.onValueChange === undefined) {
      ext.onValueChange = (a, nextEff) => {
        syncFieldChange(this, k, a, nextEff);
      };
    }
    if (ext.onBaseChange === undefined) {
      ext.onBaseChange = (_a, prevBase) => {
        if (this._sy) return;
        this._cv++;
        const onSW = this._sc._inst?.onStoreWrite;
        if (onSW === undefined) return;
        const nextSnap = readCommittedSnapshot(this);
        const prevSnap = { ...nextSnap } as Record<PropertyKey, unknown>;
        writeProp(prevSnap, k, prevBase);
        onSW(this, prevSnap, nextSnap);
      };
    }
    return atom;
  }

  subscribeField<R>(
    selector: (state: T) => R,
    listener: Subscriber<R>,
    options?: SubscribeFieldOptions<R>,
  ): Unsubscribe {
    const px = getSelectorProxy(this);
    const comp = this._sc.computed(() => selector(px), { equals: options?.equals });
    return comp.subscribe(listener);
  }

  subscribe(listener: Subscriber<T>): Unsubscribe {
    return this._rv.subscribe(() => {
      this._sh = true;
      listener(this._d);
    });
  }
}

export function createObjectStore<T extends Record<string, any>>(
  initial: T,
  scope?: ReactiveScope,
): ObjectStore<T>;
export function createObjectStore<T extends Record<string, any>>(
  scope: ReactiveScope,
  initial: T,
): ObjectStore<T>;
export function createObjectStore<T extends Record<string, any>>(
  a: T | ReactiveScope,
  b?: ReactiveScope | T,
): ObjectStore<T> {
  const isSc = a instanceof ScopeImpl;
  const sc = resolveScope(isSc ? a : (b as ReactiveScope | undefined));
  const init = (isSc ? b : a) as T;
  return new ObjectStoreImpl<T>(sc, init);
}
