'use strict';

/**
 * Engine tests for node-red-contrib-arturo.
 *
 *   npm test            # or: ARTURO_BIN=/path/to/arturo npm test
 *
 * Two groups:
 *   1. pure unit tests (message rules, timeout parsing) - always run;
 *   2. engine tests that hand real scripts to a real Arturo runtime - they are
 *      skipped (with a hint) when no runtime can be found, so the suite still
 *      works on machines without Arturo installed.
 */

const assert = require('assert');
const EventEmitter = require('events');
const path = require('path');

const { normalizeMessage } = require('../lib/message');
const { encode } = require('../lib/serialize');
const { detectBinary } = require('../lib/binary');

const REPO = path.join(__dirname, '..');
const flow = require(path.join(REPO, 'examples', 'flow.json'));

// ---------------------------------------------------------------- mini runner

let passed = 0;
const failures = [];
const skipped = [];

async function test(name, fn) {
  try {
    await fn();
    passed++;
    console.log(`  ✓ ${name}`);
  } catch (err) {
    failures.push({ name, err });
    console.log(`  ✗ ${name}\n      ${err && err.message}`);
  }
}

function section(title) {
  console.log(`\n${title}`);
}

// ------------------------------------------------------- fake Node-RED core

class Store {
  constructor() {
    this.map = new Map();
  }
  keys() {
    return [...this.map.keys()];
  }
  get(key) {
    return this.map.get(key);
  }
  set(key, value) {
    if (value === undefined) this.map.delete(key);
    else this.map.set(key, value);
  }
}

function loadNodeType() {
  const stores = new Map();
  stores.global = new Store();

  const RED = {
    nodes: {
      createNode(node, config) {
        EventEmitter.call(node);
        Object.assign(node, EventEmitter.prototype);
        node.id = config.id || 'test-node';
        node.name = config.name || 'arturo';
        node.type = 'arturo';
        node.outputs = 2;
        node.status = () => {};
        node.log = () => {};
        node.warn = () => {};
        node.debug = () => {};
        node.error = (err) => {
          node.lastError = err;
        };
        const flowStore = stores.get(config.z || 'flow') || new Store();
        stores.set(config.z || 'flow', flowStore);
        node.context = () => ({ flow: flowStore, global: stores.global });
        node.flowStore = flowStore;
      },
      registerType() {},
    },
    httpAdmin: { get() {} },
    auth: { needsPermission: () => (_req, _res, next) => next && next() },
    util: { cloneMessage: (msg) => JSON.parse(JSON.stringify(msg)) },
  };

  let Ctor = null;
  RED.nodes.registerType = (_type, ctor) => {
    Ctor = ctor;
  };
  require(path.join(REPO, 'nodes', 'arturo.js'))(RED);
  return { Ctor, stores };
}

const { Ctor, stores } = loadNodeType();

function makeNode(config) {
  return new Ctor({
    code: 'msg\\payload: "ok"',
    timeout: 0,
    maxConcurrent: 0,
    binaryPath: '',
    workdir: '',
    enableContext: false,
    logPrint: false,
    showStatus: false,
    z: 'flow',
    ...config,
  });
}

function send(node, msg) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('node did not finish in 30 s')), 30000);
    let groups = null;
    node.emit(
      'input',
      msg,
      (out) => {
        groups = out;
      },
      (err) => {
        clearTimeout(timer);
        resolve({ groups: groups || [[], []], err: err || null });
      }
    );
  });
}

// -------------------------------------------------------------- unit: output

async function unitTests() {
  section('message rules (no Arturo needed)');

  const incoming = { _msgid: 'm1', payload: 'hello', topic: 't', custom: { deep: [1, 2] } };
  const encoded = encode(incoming, 'msg').value;

  await test('a dictionary built by the script keeps the whole incoming message', () => {
    const out = normalizeMessage({ payload: 'new' }, encoded, incoming);
    assert.deepStrictEqual(out, { _msgid: 'm1', payload: 'new', topic: 't', custom: { deep: [1, 2] } });
    assert.notStrictEqual(out, incoming, 'must be a copy, never the live message');
  });

  await test('script keys win over the incoming message', () => {
    const out = normalizeMessage({ payload: 'x', topic: 'y' }, encoded, incoming);
    assert.deepStrictEqual(out, { _msgid: 'm1', payload: 'x', topic: 'y', custom: { deep: [1, 2] } });
  });

  await test('a scalar becomes payload, every other field survives', () => {
    const out = normalizeMessage('ABC', encoded, incoming);
    assert.deepStrictEqual(out, { _msgid: 'm1', payload: 'ABC', topic: 't', custom: { deep: [1, 2] } });
  });

  await test('null / undefined drops the message', () => {
    assert.strictEqual(normalizeMessage(null, encoded, incoming), null);
    assert.strictEqual(normalizeMessage(undefined, encoded, incoming), null);
  });

  await test('without an encoded snapshot the live message is used as the base', () => {
    assert.deepStrictEqual(normalizeMessage('X', undefined, { payload: 'p', topic: 'q' }), { payload: 'X', topic: 'q' });
    assert.deepStrictEqual(normalizeMessage({ payload: 'X' }, undefined, { payload: 'p', topic: 'q' }), { payload: 'X', topic: 'q' });
  });

  await test('with nothing at all the result is still a message object', () => {
    assert.deepStrictEqual(normalizeMessage('only', undefined, undefined), { payload: 'only' });
  });

  await test('Buffer / Date markers are restored', () => {
    const encBuf = encode({ payload: Buffer.from('hi') }, 'msg').value;
    const out = normalizeMessage(encBuf, encoded, incoming);
    assert.ok(Buffer.isBuffer(out.payload));
    assert.strictEqual(out.payload.toString(), 'hi');
    assert.strictEqual(out.topic, 't');
  });

  await test('arrays stay a payload value', () => {
    const out = normalizeMessage([1, 2, 3], encoded, incoming);
    assert.deepStrictEqual(out.payload, [1, 2, 3]);
    assert.strictEqual(out.topic, 't');
  });

  await test('__proto__ from the script cannot pollute Object.prototype', () => {
    const out = normalizeMessage(JSON.parse('{"payload":"x","__proto__":{"polluted":true}}'), encoded, incoming);
    assert.strictEqual({}.polluted, undefined);
    assert.strictEqual(out.payload, 'x');
  });

  section('timeout setting (no Arturo needed)');

  await test('defaults to 0 = no watchdog', () => {
    assert.strictEqual(makeNode({}).timeout, 0);
    assert.strictEqual(makeNode({ timeout: undefined }).timeout, 0);
    assert.strictEqual(makeNode({ timeout: '' }).timeout, 0);
    assert.strictEqual(makeNode({ timeout: '0' }).timeout, 0);
  });

  await test('0 / negative / invalid values all mean "no limit"', () => {
    assert.strictEqual(makeNode({ timeout: 0 }).timeout, 0);
    assert.strictEqual(makeNode({ timeout: -5 }).timeout, 0);
    assert.strictEqual(makeNode({ timeout: 'abc' }).timeout, 0);
  });

  await test('a positive value is used as-is', () => {
    assert.strictEqual(makeNode({ timeout: '2500' }).timeout, 2500);
    assert.strictEqual(makeNode({ timeout: 400 }).timeout, 400);
  });
}

// ------------------------------------------------------- engine: real Arturo

function exampleIncoming(inject, id) {
  let payload = inject.payload;
  if (inject.payloadType === 'json') payload = JSON.parse(payload);
  const msg = { _msgid: id, payload };
  if (inject.topic) msg.topic = inject.topic;
  return msg;
}

async function engineTests(binary) {
  const arturoNodes = flow.filter((n) => n.type === 'arturo');
  const injects = flow.filter((n) => n.type === 'inject');

  section(`examples/flow.json on real Arturo (${binary.version})`);

  for (let i = 0; i < arturoNodes.length; i++) {
    const cfg = { ...arturoNodes[i], binaryPath: binary.path, timeout: 0 };
    const inject = injects[i];
    await test(`${cfg.name}`, async () => {
      const node = makeNode(cfg);
      const { groups, err } = await send(node, exampleIncoming(inject, `msg-${i}`));
      const out = groups[0][0];

      if (i === 0) {
        assert.strictEqual(out.payload.upper, 'ARTURO IS A SIMPLE, EXPRESSIVE LANGUAGE');
        assert.strictEqual(out.payload.length, 39);
        assert.strictEqual(out.payload.words, 6);
      } else if (i === 1) {
        assert.strictEqual(out.payload.greeting, 'Hi Ada');
        assert.strictEqual(out.payload.adult, true);
        assert.strictEqual(out.payload.nextYear, 38);
      } else if (i === 2) {
        assert.deepStrictEqual(out.payload, [1, 4, 9, 16, 25]);
      } else if (i === 3) {
        assert.strictEqual(out.payload.hits, 1);
        const again = await send(makeNode(cfg), exampleIncoming(inject, 'msg-4b'));
        assert.strictEqual(again.groups[0][0].payload.hits, 2, 'flow context must persist');
      } else if (i === 4) {
        assert.strictEqual(out.payload.iterations, 3000000);
      } else if (i === 5) {
        assert.deepStrictEqual(groups[0], []);
        const errMsg = groups[1][0];
        assert.ok(errMsg, 'errors go to output 2');
        assert.strictEqual(errMsg.error.kind, 'runtime');
        assert.ok(/Division by zero/i.test(errMsg.error.message));
        assert.strictEqual(errMsg._msgid, 'msg-5', 'output 2 keeps the whole message');
        assert.strictEqual(errMsg.payload, 'boom');
        assert.ok(err instanceof Error, 'the error must also be reported (done(err))');
      }
    });
  }

  section(`complete messages on real Arturo (${binary.version})`);

  await test('a brand new dictionary keeps _msgid / topic / nested fields', async () => {
    const { groups } = await send(makeNode({ code: 'msg: #["payload": "new"]', binaryPath: binary.path }), {
      _msgid: 'm1',
      payload: 'old',
      topic: 't',
      custom: { deep: [1, 2] },
    });
    assert.deepStrictEqual(groups[0][0], {
      _msgid: 'm1',
      payload: 'new',
      topic: 't',
      custom: { deep: [1, 2] },
    });
  });

  await test('a scalar replaces payload only', async () => {
    const { groups } = await send(makeNode({ code: 'msg: upper "abc"', binaryPath: binary.path }), {
      _msgid: 'm2',
      payload: 'x',
      topic: 'keep',
    });
    assert.strictEqual(groups[0][0].payload, 'ABC');
    assert.strictEqual(groups[0][0].topic, 'keep');
  });

  await test('every sends entry is a complete message', async () => {
    const code = '\'sends ++ #[port: 0 msg: #["payload": "first"]]\n\'sends ++ #[port: 1 msg: #["payload": "second"]]';
    const { groups } = await send(makeNode({ code, binaryPath: binary.path }), {
      _msgid: 'm3',
      payload: 'in',
      topic: 'shared',
    });
    assert.strictEqual(groups[0][0].payload, 'first');
    assert.strictEqual(groups[0][0].topic, 'shared');
    assert.strictEqual(groups[1][0].payload, 'second');
    assert.strictEqual(groups[1][0].topic, 'shared');
  });

  await test('errors keep the whole message on output 2', async () => {
    const { groups } = await send(makeNode({ code: 'msg\\payload: 10 / 0', binaryPath: binary.path }), {
      _msgid: 'm4',
      payload: 'boom',
      topic: 'err',
    });
    assert.deepStrictEqual(groups[0], []);
    const errMsg = groups[1][0];
    assert.strictEqual(errMsg._msgid, 'm4');
    assert.strictEqual(errMsg.topic, 'err');
    assert.strictEqual(errMsg.payload, 'boom');
    assert.strictEqual(errMsg.error.kind, 'runtime');
    assert.strictEqual(errMsg.error.line, 1);
  });

  section(`timeout on real Arturo (${binary.version})`);

  await test('timeout 0 lets a slow script finish', async () => {
    const started = Date.now();
    const { groups } = await send(makeNode({ code: 'pause 700\nmsg\\payload: "slept"', binaryPath: binary.path }), {
      _msgid: 'm5',
      payload: null,
    });
    const ms = Date.now() - started;
    assert.strictEqual(groups[0][0].payload, 'slept');
    assert.ok(ms >= 650, `script really ran (${ms} ms)`);
  });

  await test('the default (no timeout) also lets it finish', async () => {
    const node = makeNode({ code: 'pause 600\nmsg\\payload: "default"', binaryPath: binary.path });
    node.timeout = 0;
    const { groups } = await send(node, { _msgid: 'm6', payload: null });
    assert.strictEqual(groups[0][0].payload, 'default');
  });

  await test('an explicit timeout still kills a runaway script', async () => {
    const started = Date.now();
    const { groups } = await send(makeNode({ code: 'while [true] []', timeout: 300, binaryPath: binary.path }), {
      _msgid: 'm7',
      payload: 'x',
      topic: 'loop',
    });
    const ms = Date.now() - started;
    assert.deepStrictEqual(groups[0], []);
    assert.strictEqual(groups[1][0].error.kind, 'timeout');
    assert.strictEqual(groups[1][0].topic, 'loop', 'the error message is complete too');
    assert.ok(ms < 5000, `killed quickly (${ms} ms)`);
  });

  section(`context and types on real Arturo (${binary.version})`);

  await test('flow context write-back', async () => {
    const node = makeNode({ code: 'flowSet\\counter: 41 + 1\nmsg\\payload: flow', enableContext: true, binaryPath: binary.path });
    await send(node, { _msgid: 'm8', payload: null });
    assert.strictEqual(node.flowStore.get('counter'), 42);
  });

  await test('flowUnset removes the key from the context store', async () => {\n    const node = makeNode({ code: '\\'flowUnset ++ "obsolete"\\nmsg\\\\payload: "deleted"', enableContext: true, binaryPath: binary.path });\n    node.flowStore.set('obsolete', 'old value');\n    await send(node, { _msgid: 'm8b', payload: null });\n    assert.strictEqual(node.flowStore.get('obsolete'), undefined);\n    assert.strictEqual(node.flowStore.keys().includes('obsolete'), false);\n  });\n\n  await test('Buffer round trip', async () => {
    const { groups } = await send(
      makeNode({ code: 'msg\\payload: #["__nrArturoType": "buffer" "base64": encode "hello"]', binaryPath: binary.path }),
      { _msgid: 'm9', payload: null }
    );
    assert.ok(Buffer.isBuffer(groups[0][0].payload));
    assert.strictEqual(groups[0][0].payload.toString(), 'hello');
  });

  await test('Date round trip', async () => {
    const when = new Date('2026-12-13T10:00:00.000Z');
    const { groups } = await send(makeNode({ code: 'msg\\other: msg\\payload', binaryPath: binary.path }), {
      _msgid: 'm10',
      payload: when,
    });
    assert.ok(groups[0][0].other instanceof Date);
    assert.strictEqual(groups[0][0].other.toISOString(), when.toISOString());
  });

  await test('syntax errors are reported quickly, with the editor line number', async () => {
    const started = Date.now();
    const { groups } = await send(makeNode({ code: 'this is not arturo (((', binaryPath: binary.path }), {
      _msgid: 'm11',
      payload: 'x',
    });
    const ms = Date.now() - started;
    assert.strictEqual(groups[1][0].error.kind, 'syntax');
    assert.ok(ms < 5000, `reported quickly (${ms} ms)`);
  });
}

// -------------------------------------------------------------------- main

(async () => {
  await unitTests();

  let binary = null;
  try {
    binary = await detectBinary(process.env.ARTURO_BIN || '');
  } catch (err) {
    skipped.push('engine tests');
    console.log('\nengine tests (real Arturo)');
    console.log('  ⊘ skipped: no Arturo runtime found.');
    console.log('    Install Arturo, or point ARTURO_BIN at the executable, e.g.');
    console.log('    ARTURO_BIN=/path/to/arturo npm test');
  }

  if (binary) {
    try {
      await engineTests(binary);
    } catch (err) {
      failures.push({ name: 'engine tests crashed', err });
      console.log(`  ✗ engine tests crashed: ${err && err.message}`);
    }
  }

  console.log(`\n${passed} passed, ${failures.length} failed${skipped.length ? `, ${skipped.length} group(s) skipped` : ''}`);
  if (failures.length) {
    for (const f of failures) console.error(`\nFAILED: ${f.name}\n${f.err && f.err.stack ? f.err.stack : f.err}`);
    process.exit(1);
  }
})();
