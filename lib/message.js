'use strict';

/**
 * Turn the value an Arturo script left in `msg` into an outgoing Node-RED
 * message (the same rules the node uses, kept here so they can be unit tested).
 */

const { decode, encode, isPlainObject } = require('./serialize');

const isDictionaryLike = (v) =>
  v !== null &&
  typeof v === 'object' &&
  !Array.isArray(v) &&
  !Buffer.isBuffer(v) &&
  !(v instanceof Date) &&
  !(v instanceof Error) &&
  !(v instanceof RegExp);

/**
 * @param {*} value            what the script left in `msg` (JSON value)
 * @param {object} [original]  a JSON-safe *encoded* copy of the incoming message
 * @returns {object|null} the message to send, or null to send nothing
 */
function normalizeMessage(value, original) {
  if (value === null || value === undefined) return null;

  const decoded = decode(value);

  // A dictionary is the message itself - exactly like a function node.
  if (isDictionaryLike(decoded)) return decoded;

  // Anything else becomes the payload of a copy of the incoming message.
  const base = original !== undefined && original !== null ? decode(cloneJson(original)) : null;
  if (isPlainObject(base)) {
    base.payload = decoded;
    return base;
  }
  return { payload: decoded };
}

function cloneJson(value) {
  return JSON.parse(JSON.stringify(value));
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

const RESERVED = new Set(['__proto__', 'constructor', 'prototype']);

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
