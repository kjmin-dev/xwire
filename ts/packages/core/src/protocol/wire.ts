export function encode(value: unknown): string {
  return JSON.stringify(value, (_key, v: unknown) => {
    if (typeof v === 'bigint') {
      const num = Number(v);
      return Number.isSafeInteger(num) ? num : String(v);
    }
    if (
      (typeof v === 'number' && !Number.isFinite(v)) ||
      typeof v === 'undefined' ||
      typeof v === 'symbol' ||
      typeof v === 'function'
    ) {
      throw new TypeError('Expected a JSON wire value');
    }
    return v;
  });
}
