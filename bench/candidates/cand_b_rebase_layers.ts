import type {
  BenchScope,
  CandidateModule,
  ObjectStoreHandle,
  OptimisticLayerHandle,
  ReadableSignal,
  WritableSignal,
} from '../contract.ts';

// Bitmask flags (plain numeric constants for Node v26 native erasable TypeScript)
const F_MUTABLE = 1 << 0;
const F_WATCHING = 1 << 1;
const F_RECURSED_CHECK = 1 << 2;
const F_DIRTY = 1 << 3;
const F_PENDING = 1 << 4;
const F_QUEUED = 1 << 5;
const F_DISPOSED = 1 << 6;
const F_IS_ATOM = 1 << 7;
const F_IS_EFFECT = 1 << 8;
const F_HAS_VALUE = 1 << 9;
const F_IS_DRAFT_EVAL = 1 << 10;
const F_DRAFT_RUNNING = 1 << 11;

const NOOP = (): void => {};
const hasOwn = Object.prototype.hasOwnProperty;

type DepNode<T = any> = AtomNode<T> | ComputedNode<T>;
type SubNode = ComputedNode<any> | EffectNode<any>;

class Link {
  dep: DepNode;
  sub: SubNode;
  version: number;
  _evalId: number;
  prevSub: Link | undefined;
  nextSub: Link | undefined;
  prevDep: Link | undefined;
  nextDep: Link | undefined;

  constructor(dep: DepNode, sub: SubNode, version: number, evalId: number) {
    this.dep = dep;
    this.sub = sub;
    this.version = version;
    this._evalId = evalId;
    this.prevSub = undefined;
    this.nextSub = undefined;
    this.prevDep = undefined;
    this.nextDep = undefined;
  }
}

class IntentEntry<T> {
  layer: OptimisticLayerImpl;
  updater: (prev: T) => T;

  constructor(layer: OptimisticLayerImpl, updater: (prev: T) => T) {
    this.layer = layer;
    this.updater = updater;
  }
}

class DraftEvalSentinel {
  flags: number;

  constructor() {
    this.flags = F_IS_DRAFT_EVAL;
  }
}

class AtomNode<T> implements WritableSignal<T> {
  _scope: ScopeRuntime;
  flags: number;
  _version: number;
  subs: Link | undefined;
  subsTail: Link | undefined;
  _lastLink: Link | undefined;
  _value: T;
  _baseValue: T;
  _baseVersion: number;
  _equals: ((a: T, b: T) => boolean) | undefined;
  _intents: IntentEntry<T>[] | undefined;

  constructor(
    scope: ScopeRuntime,
    initial: T,
    equals: ((a: T, b: T) => boolean) | undefined,
  ) {
    this._scope = scope;
    this.flags = F_MUTABLE | F_IS_ATOM;
    this._version = 0;
    this.subs = undefined;
    this.subsTail = undefined;
    this._lastLink = undefined;
    this._value = initial;
    this._baseValue = initial;
    this._baseVersion = 0;
    this._equals = equals;
    this._intents = undefined;
  }

  get(): T {
    const scope = this._scope;
    const sub = scope.activeSub;
    if (sub !== undefined) {
      if ((sub.flags & F_IS_DRAFT_EVAL) !== 0) {
        return scope._activeDraft!._readAtom(this);
      }
      linkDep(this, sub as ComputedNode<any>, scope);
    }
    return this._value;
  }

  set(next: T | ((prev: T) => T)): void {
    const prevBase = this._baseValue;
    const nextBase =
      typeof next === 'function' ? (next as (prev: T) => T)(prevBase) : next;
    const eq = this._equals;
    if (eq === undefined ? Object.is(prevBase, nextBase) : eq(prevBase, nextBase)) {
      return;
    }
    this._baseValue = nextBase;
    this._baseVersion++;
    if (this._intents === undefined) {
      this._value = nextBase;
      this._version++;
      const scope = this._scope;
      scope.writeEpoch++;
      const subs = this.subs;
      if (subs !== undefined) {
        propagate(subs, scope);
        if (scope.batchDepth === 0) {
          flushEffects(scope);
        }
      }
      return;
    }
    this._recomputeEffective();
  }

  _setDirectBase(nextBase: T): void {
    const prevBase = this._baseValue;
    const eq = this._equals;
    if (eq === undefined ? Object.is(prevBase, nextBase) : eq(prevBase, nextBase)) {
      return;
    }
    this._baseValue = nextBase;
    this._baseVersion++;
    if (this._intents === undefined) {
      this._value = nextBase;
      this._version++;
      const scope = this._scope;
      scope.writeEpoch++;
      const subs = this.subs;
      if (subs !== undefined) {
        propagate(subs, scope);
        if (scope.batchDepth === 0) {
          flushEffects(scope);
        }
      }
      return;
    }
    this._recomputeEffective();
  }

  _applyEffective(nextVal: T): void {
    const prevVal = this._value;
    const eq = this._equals;
    if (eq === undefined ? Object.is(prevVal, nextVal) : eq(prevVal, nextVal)) {
      return;
    }
    this._value = nextVal;
    this._version++;
    const scope = this._scope;
    scope.writeEpoch++;
    const subs = this.subs;
    if (subs !== undefined) {
      propagate(subs, scope);
      if (scope.batchDepth === 0) {
        flushEffects(scope);
      }
    }
  }

  _recomputeEffective(): void {
    const intents = this._intents;
    let nextVal = this._baseValue;
    if (intents !== undefined) {
      for (let i = 0, len = intents.length; i < len; i++) {
        nextVal = intents[i]!.updater(nextVal);
      }
    }
    this._applyEffective(nextVal);
  }

  _addLayerIntent(layer: OptimisticLayerImpl, updater: (prev: T) => T): void {
    const entry = new IntentEntry<T>(layer, updater);
    let intents = this._intents;
    let insertedIdx: number;
    if (intents === undefined) {
      intents = [entry];
      this._intents = intents;
      insertedIdx = 0;
    } else {
      const len = intents.length;
      if (len === 0 || intents[len - 1]!.layer._seq <= layer._seq) {
        intents.push(entry);
        insertedIdx = len;
      } else {
        let i = len;
        while (i > 0 && intents[i - 1]!.layer._seq > layer._seq) {
          i--;
        }
        intents.splice(i, 0, entry);
        insertedIdx = i;
      }
    }
    let nextVal = this._baseValue;
    try {
      for (let i = 0, len = intents.length; i < len; i++) {
        nextVal = intents[i]!.updater(nextVal);
      }
    } catch (err) {
      // Roll back ONLY if an updater threw while folding; subscriber errors must not corrupt intents
      intents.splice(insertedIdx, 1);
      if (intents.length === 0) {
        this._intents = undefined;
      }
      throw err;
    }
    this._applyEffective(nextVal);
  }

  _removeLayerIntents(layer: OptimisticLayerImpl): void {
    const intents = this._intents;
    if (intents === undefined) return;
    let writeIdx = 0;
    const len = intents.length;
    for (let i = 0; i < len; i++) {
      const entry = intents[i]!;
      if (entry.layer !== layer) {
        intents[writeIdx++] = entry;
      }
    }
    if (writeIdx === len) return;
    if (writeIdx === 0) {
      this._intents = undefined;
    } else {
      intents.length = writeIdx;
    }
    this._recomputeEffective();
  }

  _stripLayerIntentsKeepArray(layer: OptimisticLayerImpl): void {
    const intents = this._intents;
    if (intents === undefined) return;
    let writeIdx = 0;
    const len = intents.length;
    for (let i = 0; i < len; i++) {
      const entry = intents[i]!;
      if (entry.layer !== layer) {
        intents[writeIdx++] = entry;
      }
    }
    intents.length = writeIdx;
  }
}

class ComputedNode<T> implements ReadableSignal<T> {
  _scope: ScopeRuntime;
  flags: number;
  _version: number;
  subs: Link | undefined;
  subsTail: Link | undefined;
  _lastLink: Link | undefined;
  deps: Link | undefined;
  depsTail: Link | undefined;
  _value: T;
  _fn: (prev?: T) => T;
  _equals: ((a: T, b: T) => boolean) | undefined;
  _checkedEpoch: number;
  _evalId: number;

  constructor(
    scope: ScopeRuntime,
    fn: (prev?: T) => T,
    equals: ((a: T, b: T) => boolean) | undefined,
  ) {
    this._scope = scope;
    this.flags = F_MUTABLE;
    this._version = 0;
    this.subs = undefined;
    this.subsTail = undefined;
    this._lastLink = undefined;
    this.deps = undefined;
    this.depsTail = undefined;
    this._value = undefined as T;
    this._fn = fn;
    this._equals = equals;
    this._checkedEpoch = 0;
    this._evalId = 0;
  }

  get(): T {
    const scope = this._scope;
    const sub = scope.activeSub;
    if (sub !== undefined && (sub.flags & F_IS_DRAFT_EVAL) !== 0) {
      return scope._activeDraft!._readComputed(this);
    }
    const flags = this.flags;
    if ((flags & F_RECURSED_CHECK) !== 0) {
      throw new Error('Circular dependency detected');
    }
    if ((flags & F_WATCHING) !== 0) {
      if ((flags & (F_DIRTY | F_PENDING)) !== 0) {
        if ((flags & F_DIRTY) !== 0 || checkDirty(this, scope)) {
          updateComputed(this, scope);
        }
      }
    } else if (this._checkedEpoch !== scope.writeEpoch) {
      ensureUnwatchedFresh(this, scope);
    }
    if (sub !== undefined) {
      linkDep(this, sub as ComputedNode<any>, scope);
    }
    return this._value;
  }
}

class EffectNode<T> {
  _scope: ScopeRuntime;
  flags: number;
  deps: Link | undefined;
  nextQueued: EffectNode<any> | undefined;
  _listener: (val: T) => void;
  _lastValue: T;

  constructor(
    scope: ScopeRuntime,
    listener: (val: T) => void,
    initialValue: T,
  ) {
    this._scope = scope;
    this.flags = F_WATCHING | F_IS_EFFECT;
    this.deps = undefined;
    this.nextQueued = undefined;
    this._listener = listener;
    this._lastValue = initialValue;
  }
}

// ---------------------------------------------------------------------------
// Link & Graph Primitives (Monomorphic, Zero-Allocation Steady State)
// ---------------------------------------------------------------------------

function linkSub(link: Link, dep: DepNode): void {
  const prevTail = dep.subsTail;
  link.prevSub = prevTail;
  link.nextSub = undefined;
  if (prevTail !== undefined) {
    prevTail.nextSub = link;
  } else {
    dep.subs = link;
  }
  dep.subsTail = link;
}

function unlinkSub(link: Link, dep: DepNode): void {
  const prev = link.prevSub;
  const next = link.nextSub;
  if (prev !== undefined) {
    prev.nextSub = next;
  } else {
    dep.subs = next;
  }
  if (next !== undefined) {
    next.prevSub = prev;
  } else {
    dep.subsTail = prev;
  }
  link.prevSub = undefined;
  link.nextSub = undefined;
}

function linkDep(dep: DepNode, sub: ComputedNode<any>, scope: ScopeRuntime): void {
  const prevDep = sub.depsTail;
  if (prevDep !== undefined && prevDep.dep === dep) {
    return;
  }
  const evalId = sub._evalId;
  const nextDep = prevDep !== undefined ? prevDep.nextDep : sub.deps;
  if (nextDep !== undefined && nextDep.dep === dep) {
    nextDep.version = dep._version;
    nextDep._evalId = evalId;
    dep._lastLink = nextDep;
    sub.depsTail = nextDep;
    return;
  }

  const last = dep._lastLink;
  if (last !== undefined && last.sub === sub && last._evalId !== -1) {
    if (last._evalId === evalId) {
      return;
    }
    // Reordered dependency from previous evaluation: move `last` right after `prevDep` in O(1)
    const lPrev = last.prevDep!;
    const lNext = last.nextDep;
    lPrev.nextDep = lNext;
    if (lNext !== undefined) {
      lNext.prevDep = lPrev;
    }
    last.prevDep = prevDep;
    last.nextDep = nextDep;
    if (prevDep !== undefined) {
      prevDep.nextDep = last;
    } else {
      sub.deps = last;
    }
    if (nextDep !== undefined) {
      nextDep.prevDep = last;
    }
    last.version = dep._version;
    last._evalId = evalId;
    sub.depsTail = last;
    return;
  }

  const link = new Link(dep, sub, dep._version, evalId);
  dep._lastLink = link;
  link.prevDep = prevDep;
  link.nextDep = nextDep;
  if (prevDep !== undefined) {
    prevDep.nextDep = link;
  } else {
    sub.deps = link;
  }
  if (nextDep !== undefined) {
    nextDep.prevDep = link;
  }
  sub.depsTail = link;

  if ((sub.flags & F_WATCHING) !== 0) {
    linkSub(link, dep);
    if ((dep.flags & (F_IS_ATOM | F_WATCHING)) === 0) {
      watchNode(dep as ComputedNode<any>, scope);
    }
  }
}

function purgeDeps(sub: ComputedNode<any>, scope: ScopeRuntime): void {
  const tail = sub.depsTail;
  let stale = tail !== undefined ? tail.nextDep : sub.deps;
  if (stale === undefined) return;

  if (tail !== undefined) {
    tail.nextDep = undefined;
  } else {
    sub.deps = undefined;
  }

  const isWatching = (sub.flags & F_WATCHING) !== 0;
  while (stale !== undefined) {
    const next: Link | undefined = stale.nextDep;
    stale.prevDep = undefined;
    stale.nextDep = undefined;
    stale._evalId = -1;
    const dep = stale.dep;
    if (dep._lastLink === stale) {
      dep._lastLink = undefined;
    }
    if (isWatching) {
      unlinkSub(stale, dep);
      if ((dep.flags & F_IS_ATOM) === 0 && dep.subs === undefined) {
        unwatchNode(dep as ComputedNode<any>, scope);
      }
    }
    stale = next;
  }
}

function watchNode(root: ComputedNode<any>, scope: ScopeRuntime): void {
  const stack = scope._watchStack;
  let sp = 0;
  let cur: ComputedNode<any> = root;
  while (true) {
    if ((cur.flags & F_WATCHING) === 0) {
      cur.flags = (cur.flags & ~(F_DIRTY | F_PENDING)) | F_WATCHING;
      let link = cur.deps;
      while (link !== undefined) {
        const dep = link.dep;
        linkSub(link, dep);
        if ((dep.flags & (F_IS_ATOM | F_WATCHING)) === 0) {
          stack[sp++] = dep as ComputedNode<any>;
        }
        link = link.nextDep;
      }
    }
    if (sp === 0) return;
    cur = stack[--sp]!;
    stack[sp] = undefined;
  }
}

function unwatchNode(root: ComputedNode<any>, scope: ScopeRuntime): void {
  const stack = scope._watchStack;
  let sp = 0;
  let cur: ComputedNode<any> = root;
  while (true) {
    if ((cur.flags & F_WATCHING) !== 0 && cur.subs === undefined) {
      cur.flags &= ~(F_WATCHING | F_DIRTY | F_PENDING);
      let link = cur.deps;
      while (link !== undefined) {
        const dep = link.dep;
        unlinkSub(link, dep);
        if (
          (dep.flags & F_IS_ATOM) === 0 &&
          dep.subs === undefined &&
          (dep.flags & F_WATCHING) !== 0
        ) {
          stack[sp++] = dep as ComputedNode<any>;
        }
        link = link.nextDep;
      }
    }
    if (sp === 0) return;
    cur = stack[--sp]!;
    stack[sp] = undefined;
  }
}

function enqueueEffect(scope: ScopeRuntime, effect: EffectNode<any>): void {
  const tail = scope.queuedEffectsTail;
  if (tail !== undefined) {
    tail.nextQueued = effect;
  } else {
    scope.queuedEffects = effect;
  }
  scope.queuedEffectsTail = effect;
}

function shallowPropagate(link: Link | undefined): void {
  while (link !== undefined) {
    const sub = link.sub;
    const flags = sub.flags;
    if ((flags & (F_PENDING | F_DIRTY)) === F_PENDING) {
      sub.flags = (flags & ~F_PENDING) | F_DIRTY;
    }
    link = link.nextSub;
  }
}

// Stackless iterative propagation (handles depth 50,000+ without stack overflow)
function propagate(firstLink: Link, scope: ScopeRuntime): void {
  const stack = scope._propStack;
  let sp = 0;

  let direct: Link | undefined = firstLink;
  while (direct !== undefined) {
    const sub = direct.sub;
    const flags = sub.flags;

    if ((flags & F_IS_EFFECT) !== 0) {
      if ((flags & F_QUEUED) === 0) {
        sub.flags = flags | F_DIRTY | F_QUEUED;
        enqueueEffect(scope, sub as EffectNode<any>);
      } else if ((flags & F_DIRTY) === 0) {
        sub.flags = (flags & ~F_PENDING) | F_DIRTY;
      }
    } else if ((flags & (F_DIRTY | F_PENDING)) === 0) {
      sub.flags = flags | F_DIRTY;
      const childSubs = (sub as ComputedNode<any>).subs;
      if (childSubs !== undefined) {
        let cur: Link = childSubs;
        while (true) {
          const csub = cur.sub;
          const cflags = csub.flags;
          if ((cflags & F_IS_EFFECT) !== 0) {
            if ((cflags & F_QUEUED) === 0) {
              csub.flags = cflags | F_PENDING | F_QUEUED;
              enqueueEffect(scope, csub as EffectNode<any>);
            } else if ((cflags & (F_DIRTY | F_PENDING)) === 0) {
              csub.flags = cflags | F_PENDING;
            }
          } else if ((cflags & (F_DIRTY | F_PENDING)) === 0) {
            csub.flags = cflags | F_PENDING;
            const grandSubs = (csub as ComputedNode<any>).subs;
            if (grandSubs !== undefined) {
              if (cur.nextSub !== undefined) {
                stack[sp++] = cur.nextSub;
              }
              cur = grandSubs;
              continue;
            }
          }
          const next = cur.nextSub;
          if (next !== undefined) {
            cur = next;
            continue;
          }
          if (sp === 0) {
            break;
          }
          cur = stack[--sp]!;
          stack[sp] = undefined;
        }
      }
    } else if ((flags & F_DIRTY) === 0) {
      sub.flags = (flags & ~F_PENDING) | F_DIRTY;
    }

    direct = direct.nextSub;
  }
}

function updateComputed<T>(node: ComputedNode<T>, scope: ScopeRuntime): boolean {
  const prevSub = scope.activeSub;
  const evalId = ++scope._evalId;
  node._evalId = evalId;
  node.depsTail = undefined;
  node.flags = (node.flags & ~(F_DIRTY | F_PENDING)) | F_RECURSED_CHECK;
  scope.activeSub = node;
  const startEpoch = scope.writeEpoch;
  let completed = false;
  let nextVal: T;
  try {
    nextVal = node._fn((node.flags & F_HAS_VALUE) !== 0 ? node._value : undefined);
    completed = true;
  } finally {
    scope.activeSub = prevSub;
    node.flags &= ~F_RECURSED_CHECK;
    if (completed) {
      purgeDeps(node, scope);
    } else {
      node.flags |= F_DIRTY;
    }
  }

  const hadVal = (node.flags & F_HAS_VALUE) !== 0;
  if (!hadVal) {
    node.flags |= F_HAS_VALUE;
    node._value = nextVal!;
    node._version++;
    node._checkedEpoch = startEpoch;
    if ((node.flags & F_WATCHING) !== 0 && node.subs !== undefined) {
      shallowPropagate(node.subs);
    }
    return true;
  }

  const eq = node._equals;
  const same = eq === undefined ? Object.is(node._value, nextVal!) : eq(node._value, nextVal!);
  node._checkedEpoch = startEpoch;
  if (same) {
    return false;
  }
  node._value = nextVal!;
  node._version++;
  if ((node.flags & F_WATCHING) !== 0 && node.subs !== undefined) {
    shallowPropagate(node.subs);
  }
  return true;
}

// Re-entrant, stackless iterative checkDirty for watched ComputedNodes
function checkDirty(root: ComputedNode<any>, scope: ScopeRuntime): boolean {
  const stack = scope._checkStack;
  const base = scope._checkSp;
  let sp = base;
  let link: Link | undefined = root.deps;

  try {
    while (true) {
      let dirty = false;

      while (link !== undefined) {
        const dep = link.dep;
        if (link.version !== dep._version) {
          dirty = true;
          break;
        }
        const dflags = dep.flags;
        if ((dflags & F_IS_ATOM) === 0) {
          if ((dflags & F_DIRTY) !== 0) {
            scope._checkSp = sp;
            updateComputed(dep as ComputedNode<any>, scope);
            if (link.version !== dep._version) {
              dirty = true;
              break;
            }
          } else if ((dflags & F_PENDING) !== 0) {
            const comp = dep as ComputedNode<any>;
            if (comp.deps !== undefined) {
              stack[sp++] = link;
              link = comp.deps;
              continue;
            }
            comp.flags &= ~F_PENDING;
            comp._checkedEpoch = scope.writeEpoch;
          }
        }
        link = link.nextDep;
      }

      if (!dirty) {
        if (sp === base) {
          root.flags &= ~F_PENDING;
          root._checkedEpoch = scope.writeEpoch;
          return false;
        }
        const parentLink = stack[--sp]!;
        stack[sp] = undefined;
        const checkedComp = parentLink.dep as ComputedNode<any>;
        checkedComp.flags &= ~F_PENDING;
        checkedComp._checkedEpoch = scope.writeEpoch;
        link = parentLink.nextDep;
        continue;
      }

      // A dependency changed -> unwind stack, updating intermediate nodes with early cutoff
      while (true) {
        if (sp === base) {
          return true;
        }
        const parentLink = stack[--sp]!;
        stack[sp] = undefined;
        const parentComp = parentLink.dep as ComputedNode<any>;
        if ((parentComp.flags & (F_DIRTY | F_PENDING)) !== 0) {
          scope._checkSp = sp;
          updateComputed(parentComp, scope);
        }
        if (parentLink.version !== parentComp._version) {
          continue;
        }
        // Early cutoff at parentComp: check next sibling dependency
        link = parentLink.nextDep;
        break;
      }
    }
  } finally {
    while (sp > base) {
      stack[--sp] = undefined;
    }
    scope._checkSp = base;
  }
}

// Re-entrant, stackless iterative freshness verification for unwatched ComputedNodes
// Uses writeEpoch memoization for O(N) unwatched diamonds and O(1) steady-state hits.
function ensureUnwatchedFresh(root: ComputedNode<any>, scope: ScopeRuntime): void {
  if ((root.flags & F_HAS_VALUE) === 0) {
    updateComputed(root, scope);
    return;
  }
  if (root.deps === undefined) {
    root._checkedEpoch = scope.writeEpoch;
    return;
  }

  const targetEpoch = scope.writeEpoch;
  const stack = scope._checkStack;
  const base = scope._checkSp;
  let sp = base;
  let link: Link | undefined = root.deps;

  try {
    while (true) {
      let dirty = false;

      while (link !== undefined) {
        const dep = link.dep;
        if (link.version !== dep._version) {
          dirty = true;
          break;
        }
        const dflags = dep.flags;
        if ((dflags & F_IS_ATOM) === 0) {
          const comp = dep as ComputedNode<any>;
          if ((dflags & F_WATCHING) !== 0) {
            if ((dflags & (F_DIRTY | F_PENDING)) !== 0) {
              scope._checkSp = sp;
              if ((dflags & F_DIRTY) !== 0 || checkDirty(comp, scope)) {
                updateComputed(comp, scope);
              }
              if (link.version !== comp._version) {
                dirty = true;
                break;
              }
            }
          } else if (comp._checkedEpoch !== targetEpoch) {
            if ((dflags & F_HAS_VALUE) === 0) {
              scope._checkSp = sp;
              updateComputed(comp, scope);
              if (link.version !== comp._version) {
                dirty = true;
                break;
              }
            } else if (comp.deps !== undefined) {
              stack[sp++] = link;
              link = comp.deps;
              continue;
            } else {
              comp._checkedEpoch = targetEpoch;
            }
          }
        }
        link = link.nextDep;
      }

      if (!dirty) {
        if (sp === base) {
          root._checkedEpoch = targetEpoch;
          return;
        }
        const parentLink = stack[--sp]!;
        stack[sp] = undefined;
        (parentLink.dep as ComputedNode<any>)._checkedEpoch = targetEpoch;
        link = parentLink.nextDep;
        continue;
      }

      // Unwind stack, recomputing intermediate unwatched nodes with early cutoff
      while (true) {
        if (sp === base) {
          scope._checkSp = base;
          updateComputed(root, scope);
          return;
        }
        const parentLink = stack[--sp]!;
        stack[sp] = undefined;
        const parentComp = parentLink.dep as ComputedNode<any>;
        scope._checkSp = sp;
        updateComputed(parentComp, scope);
        if (parentLink.version !== parentComp._version) {
          continue;
        }
        // Early cutoff at parentComp
        link = parentLink.nextDep;
        break;
      }
    }
  } finally {
    while (sp > base) {
      stack[--sp] = undefined;
    }
    scope._checkSp = base;
  }
}

function flushEffects(scope: ScopeRuntime): void {
  if (scope.flushing) return;
  scope.flushing = true;
  const prevSub = scope.activeSub;
  scope.activeSub = undefined;
  let hasError = false;
  let firstError: unknown;

  try {
    while (scope.queuedEffects !== undefined) {
      const effect = scope.queuedEffects;
      const next = effect.nextQueued;
      effect.nextQueued = undefined;
      scope.queuedEffects = next;
      if (next === undefined) {
        scope.queuedEffectsTail = undefined;
      }
      effect.flags &= ~(F_QUEUED | F_DIRTY | F_PENDING);
      if ((effect.flags & F_DISPOSED) !== 0) {
        continue;
      }
      const link = effect.deps;
      if (link === undefined) {
        continue;
      }
      try {
        const dep = link.dep;
        if ((dep.flags & F_IS_ATOM) === 0) {
          const comp = dep as ComputedNode<any>;
          const cflags = comp.flags;
          if ((cflags & (F_DIRTY | F_PENDING)) !== 0) {
            if ((cflags & F_DIRTY) !== 0 || checkDirty(comp, scope)) {
              updateComputed(comp, scope);
            }
          }
        }
        if ((effect.flags & F_DISPOSED) !== 0) {
          continue;
        }
        if (link.version !== dep._version) {
          link.version = dep._version;
          const nextVal = dep._value;
          const eq = dep._equals;
          if (
            eq === undefined
              ? !Object.is(effect._lastValue, nextVal)
              : !eq(effect._lastValue, nextVal)
          ) {
            effect._lastValue = nextVal;
            effect._listener(nextVal);
          }
        }
      } catch (err) {
        if (!hasError) {
          hasError = true;
          firstError = err;
        }
      }
    }
  } finally {
    scope.activeSub = prevSub;
    scope.flushing = false;
  }

  if (hasError) {
    throw firstError;
  }
}

// ---------------------------------------------------------------------------
// First-Class Rebaseable Optimistic Layer
// ---------------------------------------------------------------------------

class OptimisticLayerImpl implements OptimisticLayerHandle {
  _scope: ScopeRuntime;
  _seq: number;
  _active: boolean;
  _touchedAtoms: Set<AtomNode<any>>;

  constructor(scope: ScopeRuntime, seq: number) {
    this._scope = scope;
    this._seq = seq;
    this._active = true;
    this._touchedAtoms = new Set();
  }

  update<T>(sig: WritableSignal<T>, updater: (prev: T) => T): void {
    if (!this._active) return;
    const atom = sig as AtomNode<T>;
    this._touchedAtoms.add(atom);
    atom._addLayerIntent(this, updater);
  }

  revert(): void {
    if (!this._active) return;
    this._active = false;
    const touched = this._touchedAtoms;
    if (touched.size === 0) return;
    this._scope.batch(() => {
      for (const atom of touched) {
        atom._removeLayerIntents(this);
      }
      touched.clear();
    });
  }

  settle(serverUpdate?: () => void): void {
    if (!this._active) return;
    this._active = false;
    const touched = this._touchedAtoms;
    this._scope.batch(() => {
      // Keep empty _intents array during serverUpdate so if serverUpdate sets the exact
      // same value as the optimistic effective value, _recomputeEffective sees Object.is(prev, next)
      // and avoids spurious downstream recomputation & flicker.
      for (const atom of touched) {
        atom._stripLayerIntentsKeepArray(this);
      }
      try {
        if (serverUpdate !== undefined) {
          serverUpdate();
        }
      } finally {
        for (const atom of touched) {
          if (atom._intents !== undefined && atom._intents.length === 0) {
            atom._intents = undefined;
          }
          atom._recomputeEffective();
        }
        touched.clear();
      }
    });
  }
}

// ---------------------------------------------------------------------------
// Detached Draft + Optional STM Read-Set Verification
// ---------------------------------------------------------------------------

class DraftComputedEntry {
  draftVersion: number;
  writeEpoch: number;
  value: unknown;

  constructor(draftVersion: number, writeEpoch: number, value: unknown) {
    this.draftVersion = draftVersion;
    this.writeEpoch = writeEpoch;
    this.value = value;
  }
}

class DraftImpl {
  _scope: ScopeRuntime;
  _writes: Map<AtomNode<any>, unknown>;
  _readVersions: Map<AtomNode<any>, number>;
  _computedCache: Map<ComputedNode<any>, DraftComputedEntry> | undefined;
  _version: number;
  _closed: boolean;

  constructor(scope: ScopeRuntime) {
    this._scope = scope;
    this._writes = new Map();
    this._readVersions = new Map();
    this._computedCache = undefined;
    this._version = 0;
    this._closed = false;
  }

  _readAtom<T>(atom: AtomNode<T>): T {
    if (this._writes.has(atom)) {
      return this._writes.get(atom) as T;
    }
    if (!this._readVersions.has(atom)) {
      this._readVersions.set(atom, atom._baseVersion);
    }
    return atom._baseValue;
  }

  _readComputed<T>(comp: ComputedNode<T>): T {
    if ((comp.flags & F_DRAFT_RUNNING) !== 0) {
      throw new Error('Circular dependency detected');
    }
    const scope = this._scope;
    const cache = this._computedCache;
    if (cache !== undefined) {
      const entry = cache.get(comp);
      if (
        entry !== undefined &&
        entry.draftVersion === this._version &&
        entry.writeEpoch === scope.writeEpoch
      ) {
        return entry.value as T;
      }
    }

    const prevSub = scope.activeSub;
    const prevDraft = scope._activeDraft;
    scope.activeSub = scope._draftEvalNode;
    scope._activeDraft = this;
    comp.flags |= F_DRAFT_RUNNING;
    let val: T;
    try {
      const prev =
        cache !== undefined && cache.has(comp)
          ? (cache.get(comp)!.value as T)
          : (comp.flags & F_HAS_VALUE) !== 0
            ? comp._value
            : undefined;
      val = comp._fn(prev);
    } finally {
      comp.flags &= ~F_DRAFT_RUNNING;
      scope.activeSub = prevSub;
      scope._activeDraft = prevDraft;
    }

    let c = this._computedCache;
    if (c === undefined) {
      c = new Map();
      this._computedCache = c;
    }
    const existing = c.get(comp);
    if (existing !== undefined) {
      existing.draftVersion = this._version;
      existing.writeEpoch = scope.writeEpoch;
      existing.value = val;
    } else {
      c.set(comp, new DraftComputedEntry(this._version, scope.writeEpoch, val));
    }
    return val;
  }

  get<T>(sig: ReadableSignal<T>): T {
    const dep = sig as DepNode<T>;
    if ((dep.flags & F_IS_ATOM) !== 0) {
      return this._readAtom(dep as AtomNode<T>);
    }
    return this._readComputed(dep as ComputedNode<T>);
  }

  set<T>(sig: WritableSignal<T>, next: T | ((prev: T) => T)): void {
    if (this._closed) return;
    const atom = sig as AtomNode<T>;
    let nextVal: T;
    if (typeof next === 'function') {
      const prev = this._readAtom(atom);
      nextVal = (next as (prev: T) => T)(prev);
    } else {
      nextVal = next;
    }
    this._writes.set(atom, nextVal);
    this._version++;
  }

  commit(options?: { verifyReads?: boolean }): void {
    if (this._closed) return;
    if (options !== undefined && options.verifyReads === true) {
      for (const [atom, readVersion] of this._readVersions) {
        if (atom._baseVersion !== readVersion) {
          throw new Error('STM_CONFLICT');
        }
      }
    }
    this._closed = true;
    const writes = this._writes;
    if (writes.size > 0) {
      this._scope.batch(() => {
        try {
          for (const [atom, val] of writes) {
            atom._setDirectBase(val);
          }
        } finally {
          writes.clear();
          this._readVersions.clear();
          if (this._computedCache !== undefined) {
            this._computedCache.clear();
          }
        }
      });
    } else {
      this._readVersions.clear();
      if (this._computedCache !== undefined) {
        this._computedCache.clear();
      }
    }
  }

  discard(): void {
    if (this._closed) return;
    this._closed = true;
    this._writes.clear();
    this._readVersions.clear();
    if (this._computedCache !== undefined) {
      this._computedCache.clear();
    }
  }
}

// ---------------------------------------------------------------------------
// Fine-Grained Atom-Map ObjectStore
// ---------------------------------------------------------------------------

class ObjectStoreImpl<T extends Record<string, any>> implements ObjectStoreHandle<T> {
  _scope: ScopeRuntime;
  _fields: Map<string, AtomNode<any>>;
  _snapshot: T;
  _snapshotDirty: boolean;
  _keysAtom: AtomNode<number> | undefined;
  _trackedProxy: T;

  constructor(scope: ScopeRuntime, initial: T) {
    this._scope = scope;
    const fields = new Map<string, AtomNode<any>>();
    const keys = Object.keys(initial);
    const snap: Record<string, any> = {};
    for (let i = 0, len = keys.length; i < len; i++) {
      const k = keys[i]!;
      const v = initial[k];
      fields.set(k, new AtomNode(scope, v, undefined));
      snap[k] = v;
    }
    this._fields = fields;
    this._snapshot = snap as T;
    this._snapshotDirty = false;
    this._keysAtom = undefined;

    const self = this;
    this._trackedProxy = new Proxy(Object.create(null) as T, {
      get(_target, prop) {
        if (typeof prop === 'symbol') return undefined;
        const atom = fields.get(prop);
        if (atom !== undefined) {
          return atom.get();
        }
        if (self._keysAtom === undefined) {
          self._keysAtom = new AtomNode(scope, 0, undefined);
        }
        self._keysAtom.get();
        return undefined;
      },
      has(_target, prop) {
        if (typeof prop === 'symbol') return false;
        if (self._keysAtom === undefined) {
          self._keysAtom = new AtomNode(scope, 0, undefined);
        }
        self._keysAtom.get();
        return fields.has(prop);
      },
      ownKeys() {
        if (self._keysAtom === undefined) {
          self._keysAtom = new AtomNode(scope, 0, undefined);
        }
        self._keysAtom.get();
        return Array.from(fields.keys());
      },
      getOwnPropertyDescriptor(_target, prop) {
        if (typeof prop === 'symbol') return undefined;
        const atom = fields.get(prop);
        if (atom === undefined) return undefined;
        return {
          configurable: true,
          enumerable: true,
          value: atom.get(),
          writable: true,
        };
      },
    });
  }

  get(): T {
    if (this._snapshotDirty) {
      const next: Record<string, any> = {};
      for (const [k, atom] of this._fields) {
        next[k] = atom.get();
      }
      this._snapshot = next as T;
      this._snapshotDirty = false;
    } else if (this._scope.activeSub !== undefined) {
      for (const atom of this._fields.values()) {
        atom.get();
      }
    }
    return this._snapshot;
  }

  setKey<K extends keyof T>(key: K, value: T[K]): void {
    const k = key as string;
    let atom = this._fields.get(k);
    if (atom === undefined) {
      atom = new AtomNode(this._scope, value, undefined);
      this._fields.set(k, atom);
      this._snapshotDirty = true;
      if (this._keysAtom !== undefined) {
        this._keysAtom._setDirectBase(this._keysAtom._baseValue + 1);
      }
      return;
    }
    if (Object.is(atom._baseValue, value)) {
      return;
    }
    this._snapshotDirty = true;
    atom._setDirectBase(value);
  }

  set(updater: (prev: T) => T): void {
    let prev = this._snapshot;
    if (this._snapshotDirty) {
      const rebuilt: Record<string, any> = {};
      for (const [k, atom] of this._fields) {
        rebuilt[k] = atom._value;
      }
      prev = rebuilt as T;
      this._snapshot = prev;
      this._snapshotDirty = false;
    }
    const next = updater(prev);
    if (Object.is(prev, next)) {
      return;
    }

    const fields = this._fields;
    const nextKeys = Object.keys(next);
    let keysChanged = false;

    this._scope.batch(() => {
      for (let i = 0, len = nextKeys.length; i < len; i++) {
        const k = nextKeys[i]!;
        const nextVal = next[k];
        const atom = fields.get(k);
        if (atom === undefined) {
          fields.set(k, new AtomNode(this._scope, nextVal, undefined));
          keysChanged = true;
        } else if (!Object.is(atom._baseValue, nextVal)) {
          atom._setDirectBase(nextVal);
        }
      }
      if (nextKeys.length < fields.size || keysChanged) {
        for (const [k, atom] of fields) {
          if (!hasOwn.call(next, k)) {
            atom._setDirectBase(undefined);
            fields.delete(k);
            keysChanged = true;
          }
        }
      }
      if (keysChanged && this._keysAtom !== undefined) {
        this._keysAtom._setDirectBase(this._keysAtom._baseValue + 1);
      }
      this._snapshot = next;
      this._snapshotDirty = false;
    });
  }

  subscribeField<R>(selector: (s: T) => R, listener: (val: R) => void): () => void {
    const scope = this._scope;
    if (scope.isSSR) {
      return NOOP;
    }
    const proxy = this._trackedProxy;
    const derived = new ComputedNode<R>(scope, () => selector(proxy), undefined);
    return scope.subscribe(derived, listener);
  }
}

// ---------------------------------------------------------------------------
// Zero-Global Reactive Scope Runtime
// ---------------------------------------------------------------------------

class ScopeRuntime implements BenchScope {
  activeSub: ComputedNode<any> | DraftEvalSentinel | undefined;
  _activeDraft: DraftImpl | undefined;
  _draftEvalNode: DraftEvalSentinel;
  batchDepth: number;
  writeEpoch: number;
  _evalId: number;
  _layerSeq: number;
  flushing: boolean;
  isSSR: boolean;
  queuedEffects: EffectNode<any> | undefined;
  queuedEffectsTail: EffectNode<any> | undefined;
  _propStack: (Link | undefined)[];
  _checkStack: (Link | undefined)[];
  _checkSp: number;
  _watchStack: (ComputedNode<any> | undefined)[];
  _keyedAtoms: Map<string, AtomNode<any>> | undefined;
  _hydratedData: Record<string, unknown> | undefined;

  constructor(isSSR: boolean) {
    this.activeSub = undefined;
    this._activeDraft = undefined;
    this._draftEvalNode = new DraftEvalSentinel();
    this.batchDepth = 0;
    this.writeEpoch = 1;
    this._evalId = 0;
    this._layerSeq = 0;
    this.flushing = false;
    this.isSSR = isSSR;
    this.queuedEffects = undefined;
    this.queuedEffectsTail = undefined;
    this._propStack = [];
    this._checkStack = [];
    this._checkSp = 0;
    this._watchStack = [];
    this._keyedAtoms = undefined;
    this._hydratedData = undefined;
  }

  atom<T>(
    initial: T,
    options?: { equals?: (a: T, b: T) => boolean; key?: string },
  ): WritableSignal<T> {
    let initVal = initial;
    let equals: ((a: T, b: T) => boolean) | undefined = undefined;
    let key: string | undefined = undefined;
    if (options !== undefined) {
      equals = options.equals;
      key = options.key;
    }
    if (key !== undefined) {
      const hydrated = this._hydratedData;
      if (hydrated !== undefined && hasOwn.call(hydrated, key)) {
        initVal = hydrated[key] as T;
      }
      const node = new AtomNode<T>(this, initVal, equals);
      if (this._keyedAtoms === undefined) {
        this._keyedAtoms = new Map();
      }
      this._keyedAtoms.set(key, node);
      return node;
    }
    return new AtomNode<T>(this, initVal, equals);
  }

  computed<T>(
    fn: (prev?: T) => T,
    options?: { equals?: (a: T, b: T) => boolean },
  ): ReadableSignal<T> {
    return new ComputedNode<T>(
      this,
      fn,
      options !== undefined ? options.equals : undefined,
    );
  }

  subscribe<T>(sig: ReadableSignal<T>, listener: (val: T) => void): () => void {
    if (this.isSSR) {
      return NOOP;
    }
    const dep = sig as DepNode<T>;
    const prevSub = this.activeSub;
    this.activeSub = undefined;
    let initialVal: T;
    try {
      initialVal = dep.get();
    } finally {
      this.activeSub = prevSub;
    }
    const effect = new EffectNode<T>(this, listener, initialVal);
    const link = new Link(dep, effect, dep._version, 0);
    effect.deps = link;
    linkSub(link, dep);
    if ((dep.flags & (F_IS_ATOM | F_WATCHING)) === 0) {
      watchNode(dep as ComputedNode<any>, this);
    }
    const scope = this;
    return () => {
      if ((effect.flags & F_DISPOSED) !== 0) return;
      effect.flags |= F_DISPOSED;
      const l = effect.deps;
      if (l !== undefined) {
        effect.deps = undefined;
        const d = l.dep;
        unlinkSub(l, d);
        if ((d.flags & F_IS_ATOM) === 0 && d.subs === undefined) {
          unwatchNode(d as ComputedNode<any>, scope);
        }
      }
    };
  }

  batch<R>(fn: () => R): R {
    this.batchDepth++;
    let threw = true;
    try {
      const res = fn();
      threw = false;
      return res;
    } finally {
      if (--this.batchDepth === 0 && this.queuedEffects !== undefined) {
        if (threw) {
          try {
            flushEffects(this);
          } catch {
            // Preserve the exception thrown by batch body while keeping flush state clean
          }
        } else {
          flushEffects(this);
        }
      }
    }
  }

  createObjectStore<T extends Record<string, any>>(initial: T): ObjectStoreHandle<T> {
    return new ObjectStoreImpl<T>(this, initial);
  }

  createOptimisticLayer(): OptimisticLayerHandle {
    return new OptimisticLayerImpl(this, ++this._layerSeq);
  }

  createDraft(): {
    get<T>(sig: ReadableSignal<T>): T;
    set<T>(sig: WritableSignal<T>, next: T | ((prev: T) => T)): void;
    commit(options?: { verifyReads?: boolean }): void;
    discard(): void;
  } {
    return new DraftImpl(this);
  }

  dehydrate(): Record<string, unknown> {
    const out: Record<string, unknown> = {};
    const keyed = this._keyedAtoms;
    if (keyed !== undefined) {
      for (const [k, atom] of keyed) {
        out[k] = atom._baseValue;
      }
    }
    return out;
  }

  hydrate(data: Record<string, unknown>): void {
    if (this._hydratedData === undefined) {
      this._hydratedData = Object.assign(Object.create(null), data);
    } else {
      Object.assign(this._hydratedData, data);
    }
    const keyed = this._keyedAtoms;
    if (keyed === undefined) return;
    const keys = Object.keys(data);
    this.batch(() => {
      for (let i = 0, len = keys.length; i < len; i++) {
        const k = keys[i]!;
        const atom = keyed.get(k);
        if (atom !== undefined) {
          atom._setDirectBase(data[k]);
        }
      }
    });
  }
}

export const candidate: CandidateModule = {
  id: 'cand-b-rebase',
  name: 'Cand B: Rebaseable Layered Core',
  architecture:
    'Scoped Push-Pull Reactive Core + First-Class Rebaseable Optimistic Intent Layers + Detached Draft / STM Read-Verify',
  coreEntryFile: 'candidates/cand_b_rebase_layers.ts',
  capabilities: {
    ssrIsolated: true,
    exceptionSafeFlush: true,
    undefinedSetSafe: true,
    fineGrainedObjectStore: true,
    optimisticRebase: true,
    stmReadVerify: true,
    incrementalCollection: false,
    tc39Aligned: true,
  },
  createScope(options?: { mode?: 'client' | 'ssr' }): BenchScope {
    return new ScopeRuntime(options !== undefined && options.mode === 'ssr');
  },
};
