/**
 * Single canonical JSON serializer shared across proxy, daemon store, and built-in tools.
 * Produces deterministic key-sorted output matching packages/core-protocol/src/schema-sanitizer.ts.
 */
export function canonicalJson(value) {
  const seen = new Set();
  const serialize = (val, inArray) => {
    if (val !== null && typeof val === 'object' && typeof val.toJSON === 'function') {
      val = val.toJSON();
    }
    if (val === null) return 'null';
    const type = typeof val;
    if (type === 'undefined' || type === 'function' || type === 'symbol') return inArray ? 'null' : undefined;
    if (type !== 'object') return JSON.stringify(val);
    if (seen.has(val)) throw new TypeError('Converting circular structure to canonical JSON');
    seen.add(val);
    try {
      if (Array.isArray(val)) return `[${val.map(item => serialize(item, true)).join(',')}]`;
      const parts = [];
      for (const key of Object.keys(val).sort()) {
        const encoded = serialize(val[key], false);
        if (encoded !== undefined) parts.push(`${JSON.stringify(key)}:${encoded}`);
      }
      return `{${parts.join(',')}}`;
    } finally {
      seen.delete(val);
    }
  };
  return serialize(value, false) ?? 'null';
}
