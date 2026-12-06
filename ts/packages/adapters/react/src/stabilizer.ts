import type { EqualityFn } from '@zwire/core';

export class SelectorStabilizer<T, S> {
  declare _eq: EqualityFn<S>;
  declare _hs: boolean;
  declare _si: T;
  declare _ss: ((value: T) => S) | undefined;
  declare _seq: EqualityFn<S>;
  declare _so: S;
  declare _hc: boolean;
  declare _cs: ((value: T) => S) | undefined;
  declare _co: S;

  constructor(equals: EqualityFn<S> = Object.is) {
    this._eq = equals;
    this._hs = false;
    this._si = undefined as T;
    this._ss = undefined;
    this._seq = equals;
    this._so = undefined as S;
    this._hc = false;
    this._cs = undefined;
    this._co = undefined as S;
  }

  getSnapshot(input: T, selector: (value: T) => S, equals: EqualityFn<S> = this._eq): S {
    if (this._hs && this._ss === selector && this._seq === equals && Object.is(this._si, input)) {
      return this._so;
    }
    const next = selector(input);
    let stable: S;
    if (this._hc && equals(this._co, next)) {
      stable = this._co;
    } else if (this._hs && equals(this._so, next)) {
      stable = this._so;
    } else {
      stable = next;
    }
    this._hs = true;
    this._si = input;
    this._ss = selector;
    this._seq = equals;
    this._so = stable;
    return stable;
  }

  syncCommitted(selector: (value: T) => S, output: S, equals?: EqualityFn<S>): void {
    this._hc = true;
    this._cs = selector;
    this._co = output;
    if (equals !== undefined) this._eq = equals;
  }

  shouldNotify(nextInput: T): boolean {
    if (!this._hc || this._cs === undefined) return true;
    try {
      const next = this._cs(nextInput);
      return this.shouldNotifySelected(nextInput, next);
    } catch {
      return true;
    }
  }

  shouldNotifySelected(nextInput: T, nextSelected: S): boolean {
    if (!this._hc || this._cs === undefined) return true;
    const eq = this._eq;
    if (eq(this._co, nextSelected)) {
      this._hs = true;
      this._si = nextInput;
      this._ss = this._cs;
      this._seq = eq;
      this._so = this._co;
      return false;
    }
    const stable = this._hs && eq(this._so, nextSelected) ? this._so : nextSelected;
    this._hs = true;
    this._si = nextInput;
    this._ss = this._cs;
    this._seq = eq;
    this._so = stable;
    return true;
  }
}
