'use strict';

/**
 * Serialisation helpers: turn arbitrary Node-RED message / context values into
 * something that survives a JSON round-trip through the Arturo runtime, and
 * back again.
 *
 * The only "magic" is a single marker key. Values that JSON cannot express are
 * encoded as `{ "__nrArturoType": "...", ... }` and restored on the way back.
 */

const MARK = '__nrArturoType';
const SKIP = Symbol('skip');

class SerializeError extends Error {
  constructor(message) {
    super(message);
    this.name = 'SerializeError';
    this.code = 'SERIALIZE_ERROR';
  }
}

const isPlainObject = (v) => {
  if (v === null || typeof v !== 'object') return false;
  const proto = Object.getPrototypeOf(v);
  return proto === Object.prototype || proto === null;
};

/**
 * Encode a JS value into JSON-safe data.
 * @param {*} value
 * @param {string} label used in warning messages (e.g. "msg")
 * @returns {{value: *, warnings: string[], badKeys: Set<string>}}
 */
function topLevelKey(path) {
  const m = String(path).replace(/^\./, '').match(/^[^.[]+/);
  return m ? m[0] : null;
}

function encode(value, label) {
  const warnings = [];
  const badKeys = new Set(); // top level message keys that need restoring
  const stack = new Set();

  const warn = (msg, path) => {
    warnings.push(msg);
    const key = topLevelKey(path);
    if (key) badKeys.add(key);
  };

  function walk(v, path) {
    if (v === null || v === undefined) return v === undefined ? SKIP : null;

    const t = typeof v;
    if (t === 'string' || t === 'boolean') return v;
    if (t === 'number') return Number.isFinite(v) ? v : null;
    if (t === 'bigint') {
      const asNumber = Number(v);
      if (Number.isSafeInteger(asNumber)) return asNumber;
      warn(`${path}: BigInt was converted to a string`, path);
      return v.toString();
    }
    if (t === 'function') {
      warn(`${path}: functions cannot be passed to Arturo and were dropped`, path);
      return SKIP;
    }
    if (t === 'symbol') {
      warn(`${path}: symbols cannot be passed to Arturo and were dropped`, path);
      return SKIP;
    }
    if (t !== 'object') return SKIP;

    if (Buffer.isBuffer(v)) {
      return { [MARK]: 'buffer', base64: v.toString('base64') };
    }
    if (ArrayBuffer.isView(v)) {
      return {
        [MARK]: 'buffer',
        base64: Buffer.from(v.buffer, v.byteOffset, v.byteLength).toString('base64'),
      };
    }
    if (v instanceof ArrayBuffer) {
      return { [MARK]: 'buffer', base64: Buffer.from(v).toString('base64') };
    }
    if (v instanceof Date) {
      return { [MARK]: 'date', iso: Number.isNaN(v.getTime()) ? null : v.toISOString() };
    }
    if (v instanceof RegExp) {
      return { [MARK]: 'regexp', source: v.source, flags: v.flags };
    }
    if (v instanceof Error) {
      return {
        [MARK]: 'error',
        name: v.name,
        message: v.message,
        stack: typeof v.stack === 'string' ? v.stack : undefined,
      };
    }

    if (stack.has(v)) {
      // Node-RED messages from http-in contain msg.req / msg.res which are
      // circular by nature. Do not fail: mark the cycle and let the node
      // restore the original object after the script has run.
      warn(`${path}: circular reference (${label}) was replaced by null`, path);
      return { [MARK]: 'circular' };
    }
    stack.add(v);
    try {
      if (Array.isArray(v)) {
        const out = [];
        for (let i = 0; i < v.length; i++) {
          let item;
          try {
            item = walk(v[i], `${path}[${i}]`);
          } catch (err) {
            if (err instanceof SerializeError) throw err;
            item = SKIP;
          }
          if (item === SKIP) badKeys.add(topLevelKey(path));
          out.push(item === SKIP ? null : item);
        }
        return out;
      }
      if (v instanceof Map) {
        const out = {};
        for (const [k, val] of v) {
          const item = walk(val, `${path}.${k}`);
          if (item !== SKIP) out[String(k)] = item;
        }
        return out;
      }
      if (v instanceof Set) {
        const out = [];
        for (const val of v) {
          const item = walk(val, `${path}[]`);
          if (item !== SKIP) out.push(item);
        }
        return out;
      }
      // Generic object: copy enumerable own properties, skip anything that
      // cannot cross the boundary (functions, sockets, streams, ...).
      const out = {};
      let keys;
      try {
        keys = Object.keys(v);
      } catch (err) {
        warn(`${path}: object could not be inspected and was dropped`, path);
        return SKIP;
      }
      for (const k of keys) {
        let raw;
        try {
          raw = v[k];
        } catch (err) {
          warn(`${path}.${k}: property getter threw and was dropped`, `${path}.${k}`);
          continue;
        }
        if (raw !== null && typeof raw === 'object' && typeof raw.pipe === 'function' && !Buffer.isBuffer(raw)) {
          warn(`${path}.${k}: streams cannot be passed to Arturo and were dropped`, `${path}.${k}`);
          continue;
        }
        if (typeof raw === 'function') {
          warn(`${path}.${k}: functions cannot be passed to Arturo and were dropped`, `${path}.${k}`);
          continue;
        }
        let item;
        try {
          item = walk(raw, `${path}.${k}`);
        } catch (err) {
          if (err instanceof SerializeError) throw err;
          warn(`${path}.${k}: could not be serialised and was dropped`, `${path}.${k}`);
          continue;
        }
        if (item !== SKIP) out[k] = item;
      }
      return out;
    } finally {
      stack.delete(v);
    }
  }

  const encoded = walk(value, '');
  return { value: encoded === SKIP ? null : encoded, warnings, badKeys };
}

/**
 * Restore a JSON value produced by `encode` (markers → Buffer/Date/RegExp/Error).
 */
function decode(value) {
  if (value === null || typeof value !== 'object') return value;
  if (Array.isArray(value)) return value.map(decode);

  if (Object.prototype.hasOwnProperty.call(value, MARK)) {
    const kind = value[MARK];
    if (kind === 'buffer' && typeof value.base64 === 'string') {
      return Buffer.from(value.base64, 'base64');
    }
    if (kind === 'date') {
      return value.iso === null || value.iso === undefined ? new Date(NaN) : new Date(value.iso);
    }
    if (kind === 'regexp' && typeof value.source === 'string') {
      try {
        return new RegExp(value.source, value.flags || '');
      } catch (err) {
        return value.source;
      }
    }
    if (kind === 'circular') {
      return null;
    }
    if (kind === 'error') {
      const err = new Error(value.message || 'Arturo error');
      if (value.name) err.name = value.name;
      if (value.stack) err.stack = value.stack;
      return err;
    }
  }

  const out = {};
  for (const k of Object.keys(value)) out[k] = decode(value[k]);
  return out;
}

module.exports = { encode, decode, SerializeError, SKIP, MARK, isPlainObject, topLevelKey };
