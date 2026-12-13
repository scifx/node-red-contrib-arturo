'use strict';

/**
 * Turn the value an Arturo script left in `msg` into an outgoing Node-RED
 * message (the same rules the node uses, kept here so they can be unit tested).
 */

const { decode, encode, isPlainObject } = require('./serialize');

const RESERVED = new Set(['__proto__', 'constructor', 'prototype']);

const isDictionaryLike = (v) =>
  v !== null &&
  typeof v === 'object' &&
  !Array.isArray(v) &&
  !Buffer.isBuffer(v) &&
  !(v instanceof Date) &&
  !(v instanceof Error) &&
  !(v instanceof RegExp);

function cloneJson(value) {
  return JSON.parse(JSON.stringify(value));
}

const isMessageLike = (v) =>
  v !== null && typeof v === 'object' && !Array.isArray(v) && !Buffer.isBuffer(v);

/** Copy every (safe) key of `source` onto `target`; `source` wins. */
function assignKeys(target, source) {
  for (const key of Object.keys(source)) {
    if (RESERVED.has(key)) continue;
    target[key] = source[key];
  }
  return target;
}

/**
 * Build the base message the script's result is applied to.
 *
 * `original` is the JSON-safe snapshot of the incoming message; `fallback` is
 * the live incoming message, used when that snapshot is missing. Either way the
 * result is a *complete* message object, never a bare `{ payload }`.
 */
function baseMessage(original, fallback) {
  if (original !== undefined && original !== null) {
    try {
      const copy = decode(cloneJson(original));
      if (isMessageLike(copy)) return copy;
    } catch (err) {
      /* fall through to the live message */
    }
  }
  if (isMessageLike(fallback)) return assignKeys({}, fallback);
  return null;
}

/**
 * @param {*} value            what the script left in `msg` (JSON value)
 * @param {object} [original]  a JSON-safe *encoded* copy of the incoming message
 * @param {object} [fallback]  the live incoming message (used if `original` is missing)
 * @returns {object|null} the message to send, or null to send nothing
 */
function normalizeMessage(value, original, fallback) {
  if (value === null || value === undefined) return null;

  const decoded = decode(value);
  const base = baseMessage(original, fallback);

  // A dictionary is the message itself - exactly like a function node. It is
  // applied *on top of* the incoming message, so the outgoing message stays a
  // complete message: fields the script did not touch are kept, never dropped.
  if (isDictionaryLike(decoded)) return base ? assignKeys(base, decoded) : decoded;

  // Anything else becomes the payload of a copy of the incoming message, so the
  // other fields (topic, _msgid, req/res, ...) survive.
  if (base) {
    base.payload = decoded;
    return base;
  }
  return { payload: decoded };
}

/**
 * Values that cannot travel through a child process (msg.req / msg.res, live
 * streams, functions, circular structures) are put back as the *live* objects
 * from the incoming message, so that nodes such as `http response` keep working.
 *
 * @param {object} outgoing   message that is about to be sent
 * @param {object} original   the incoming message
 * @param {Set<string>|string[]} [badKeys] top level keys reported by encode()
 */
function restoreOpaque(outgoing, original, badKeys) {
  if (!isPlainObject(outgoing) || !original || typeof original !== 'object') return outgoing;
  const keys = new Set(['req', 'res']);
  (badKeys instanceof Set ? badKeys : Array.isArray(badKeys) ? badKeys : []).forEach((k) => keys.add(k));
  for (const key of keys) {
    if (weirdKey(key)) continue;
    if (Object.prototype.hasOwnProperty.call(original, key)) outgoing[key] = original[key];
  }
  return outgoing;
}

/**
 * `msg.req` (http in) is a live IncomingMessage stream - it cannot cross a
 * process boundary. Give scripts a plain, readable snapshot instead.
 */
function snapshotRequest(req) {
  if (!req || typeof req !== 'object') return null;
  const out = {};
  const fields = [
    'method', 'url', 'originalUrl', 'baseUrl', 'path', 'hostname', 'protocol',
    'ip', 'ips', 'secure', 'httpVersion', 'params', 'query', 'headers', 'body', 'cookies',
  ];
  for (const field of fields) {
    let raw;
    try {
      raw = req[field];
    } catch (err) {
      continue;
    }
    if (raw === undefined || typeof raw === 'function') continue;
    try {
      const enc = encode(raw, 'req.' + field);
      if (typeof enc.value !== 'symbol' && enc.value !== undefined) out[field] = enc.value;
    } catch (err) {
      /* skip this field */
    }
  }
  return Object.keys(out).length ? out : null;
}

/** Same idea for msg.res, but only the bits that make sense to read. */
function snapshotResponse(res) {
  if (!res || typeof res !== 'object') return null;
  const out = {};
  if (typeof res.statusCode === 'number') out.statusCode = res.statusCode;
  if (typeof res.headersSent === 'boolean') out.headersSent = res.headersSent;
  return Object.keys(out).length ? out : null;
}
const weirdKey = (k) => RESERVED.has(k);

module.exports = { normalizeMessage, isDictionaryLike, restoreOpaque, snapshotRequest, snapshotResponse };
