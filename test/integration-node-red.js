'use strict';

/**
 * End-to-end test against a real Node-RED.
 *
 *   npm install node-red          # in this package directory
 *   ARTURO_BIN=/path/to/arturo npm run test:integration
 *
 * The script starts a throwaway Node-RED (its own user directory and port),
 * deploys a small HTTP flow and checks the node over HTTP. It is skipped (with
 * instructions) when node-red or Arturo cannot be found.
 */

const assert = require('assert');
const fs = require('fs');
const http = require('http');
const net = require('net');
const os = require('os');
const path = require('path');
const { spawn } = require('child_process');

const { detectBinary } = require('../lib/binary');

const REPO = path.join(__dirname, '..');
const PACKAGE_NAME = 'node-red-contrib-arturo';

// ---------------------------------------------------------------- utilities

function freePort() {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.on('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address();
      server.close(() => resolve(port));
    });
  });
}

function request(port, urlPath, timeout = 15000) {
  return new Promise((resolve, reject) => {
    const req = http.get({ host: '127.0.0.1', port, path: urlPath, timeout }, (res) => {
      let body = '';
      res.setEncoding('utf8');
      res.on('data', (chunk) => {
        body += chunk;
      });
      res.on('end', () => resolve({ status: res.statusCode, body }));
    });
    req.on('timeout', () => req.destroy(new Error(`request timed out: ${urlPath}`)));
    req.on('error', reject);
  });
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function findNodeRed() {
  try {
    return path.dirname(require.resolve('node-red/package.json'));
  } catch (err) {
    return null;
  }
}

// ------------------------------------------------------------------- flow

function buildFlow({ arturoPath }) {
  const resp = (id) => ({
    id: `${id}-resp`, type: 'http response', z: 'tab', name: '', statusCode: '', headers: {},
    x: 760, y: 100, wires: [],
  });
  const httpIn = (id, url) => ({
    id: `${id}-in`, type: 'http in', z: 'tab', name: url, url, method: 'get',
    upload: false, swaggerDoc: '', x: 130, y: 100, wires: [[`${id}-art`]],
  });
  const arturo = (id, code, timeout, wires) => ({
    id: `${id}-art`, type: 'arturo', z: 'tab', name: id, code, timeout,
    maxConcurrent: 0, binaryPath: arturoPath, workdir: '',
    enableContext: true, logPrint: false, showStatus: false,
    x: 380, y: 100, wires,
  });
  const fn = (id, func) => ({
    id: `${id}-fn`, type: 'function', z: 'tab', name: 'summary', func,
    outputs: 1, timeout: 0, noerr: 0, initialize: '', finalize: '', libs: [],
    x: 570, y: 260, wires: [[`${id}-resp`]],
  });

  return [
    { id: 'tab', type: 'tab', label: 'arturo integration', disabled: false, info: '' },

    httpIn('upper', '/upper'),
    arturo('upper', 'name: get msg\\req\\query "name"\nmsg\\payload: #["greeting": "hi " ++ name "upper": upper name]\nmsg\\topic: "arturo"', 0, [['upper-resp'], ['upper-resp']]),
    resp('upper'),

    httpIn('fresh', '/fresh'),
    arturo('fresh', 'msg: #["payload": #["fresh": true]]\nmsg\\topic: "arturo"', 0, [['fresh-fn'], ['fresh-resp']]),
    fn('fresh', 'msg.payload = { keys: Object.keys(msg).sort(), topic: msg.topic || null, payload: msg.payload, hasReq: !!msg.req, hasRes: !!msg.res };\nreturn msg;'),
    resp('fresh'),

    httpIn('slow', '/slow'),
    arturo('slow', 'pause 1200\nmsg\\payload: #["slept": true]', 0, [['slow-resp'], ['slow-resp']]),
    resp('slow'),

    httpIn('ret', '/ret'),
    arturo('ret', 'data: msg\ndata\\payload: #["returned": true]\nreturn data', 0, [['ret-fn'], ['ret-resp']]),
    fn('ret', 'msg.payload = { keys: Object.keys(msg).sort(), payload: msg.payload, hasReq: !!msg.req, hasRes: !!msg.res, hasMsgId: !!msg._msgid };\nreturn msg;'),
    resp('ret'),

    httpIn('loop', '/loop'),
    arturo('loop', 'while [true] []', 400, [['loop-resp'], ['loop-fn']]),
    fn('loop', 'msg.payload = { kind: msg.error && msg.error.kind, topic: msg.topic || null, hasMsgId: !!msg._msgid, hasRes: !!msg.res };\nreturn msg;'),
    resp('loop'),
  ];
}

// -------------------------------------------------------------------- main

let passed = 0;
const failures = [];

async function check(name, fn) {
  try {
    await fn();
    passed++;
    console.log(`  ✓ ${name}`);
  } catch (err) {
    failures.push({ name, err });
    console.log(`  ✗ ${name}\n      ${err && err.message}`);
  }
}

async function main() {
  const nodeRedDir = findNodeRed();
  if (!nodeRedDir) {
    console.log('integration test ⊘ skipped: node-red is not installed.');
    console.log('  cd ' + REPO + ' && npm install node-red');
    return 0;
  }

  let binary;
  try {
    binary = await detectBinary(process.env.ARTURO_BIN || '');
  } catch (err) {
    console.log('integration test ⊘ skipped: no Arturo runtime found.');
    console.log('  ARTURO_BIN=/path/to/arturo npm run test:integration');
    return 0;
  }

  const port = await freePort();
  const userDir = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'node-red-arturo-it-'));
  const nodeModules = path.join(userDir, 'node_modules');
  await fs.promises.mkdir(nodeModules, { recursive: true });
  try {
    await fs.promises.symlink(REPO, path.join(nodeModules, PACKAGE_NAME), 'junction');
  } catch (err) {
    console.log(`integration test ⊘ skipped: could not link the package (${err.message})`);
    return 0;
  }

  await fs.promises.writeFile(
    path.join(userDir, 'flows.json'),
    JSON.stringify(buildFlow({ arturoPath: binary.path }), null, 1)
  );
  await fs.promises.writeFile(
    path.join(userDir, 'settings.js'),
    `module.exports = {
  flowFile: 'flows.json',
  uiHost: '127.0.0.1',
  uiPort: ${port},
  logging: { console: { level: 'warn', metrics: false, audit: false } },
  editorTheme: { projects: { enabled: false } },
  functionExternalModules: false,
};\n`
  );

  console.log(`starting Node-RED on port ${port} (Arturo ${binary.version} from ${binary.path})`);
  const child = spawn(
    process.execPath,
    [path.join(nodeRedDir, 'red.js'), '--userDir', userDir, '-p', String(port), '--settings', path.join(userDir, 'settings.js')],
    { cwd: userDir, stdio: ['ignore', 'pipe', 'pipe'] }
  );
  let log = '';
  child.stdout.on('data', (d) => {
    log = (log + d.toString()).slice(-20000);
  });
  child.stderr.on('data', (d) => {
    log = (log + d.toString()).slice(-20000);
  });

  const stop = async () => {
    child.kill('SIGTERM');
    const deadline = Date.now() + 5000;
    while (child.exitCode === null && Date.now() < deadline) await sleep(100);
    if (child.exitCode === null) child.kill('SIGKILL');
    await fs.promises.rm(userDir, { recursive: true, force: true }).catch(() => {});
  };

  try {
    // wait until the admin API answers
    const deadline = Date.now() + 45000;
    let ready = false;
    while (Date.now() < deadline) {
      if (child.exitCode !== null) throw new Error('Node-RED exited during startup:\n' + log);
      try {
        const res = await request(port, '/flows', 2000);
        if (res.status === 200) {
          ready = true;
          break;
        }
      } catch (err) {
        /* not up yet */
      }
      await sleep(250);
    }
    if (!ready) throw new Error('Node-RED did not start within 45 s:\n' + log);

    // give the flows a moment to wire up their HTTP routes
    await sleep(500);

    console.log('flow deployed, running checks:');

    await check('http in -> arturo -> http response', async () => {
      const res = await request(port, '/upper?name=ada');
      assert.strictEqual(res.status, 200);
      assert.deepStrictEqual(JSON.parse(res.body), { greeting: 'hi ada', upper: 'ADA' });
    });

    await check('a script-built message is still complete (uses msg.req / http response)', async () => {
      const res = await request(port, '/fresh');
      assert.strictEqual(res.status, 200);
      const body = JSON.parse(res.body);
      assert.deepStrictEqual(body.payload, { fresh: true });
      assert.strictEqual(body.topic, 'arturo');
      assert.ok(body.keys.includes('_msgid'), 'keeps _msgid: ' + body.keys.join(','));
      assert.ok(body.keys.includes('req'), 'keeps req');
      assert.ok(body.keys.includes('res'), 'keeps res');
      assert.strictEqual(body.hasReq, true);
      assert.strictEqual(body.hasRes, true);
    });

    await check('return (function-node paradigm) works through http in/out', async () => {
      const res = await request(port, '/ret');
      assert.strictEqual(res.status, 200);
      const body = JSON.parse(res.body);
      assert.deepStrictEqual(body.payload, { returned: true });
      assert.ok(body.keys.includes('_msgid'), 'keeps _msgid: ' + body.keys.join(','));
      assert.ok(body.keys.includes('req'), 'keeps req');
      assert.ok(body.keys.includes('res'), 'keeps res');
      assert.strictEqual(body.hasReq, true);
      assert.strictEqual(body.hasRes, true);
    });

    await check('timeout 0 lets a 1.2 s script answer normally', async () => {
      const started = Date.now();
      const res = await request(port, '/slow', 20000);
      const ms = Date.now() - started;
      assert.strictEqual(res.status, 200);
      assert.deepStrictEqual(JSON.parse(res.body), { slept: true });
      assert.ok(ms >= 1100, `really waited for the script (${ms} ms)`);
    });

    await check('an explicit timeout goes to output 2, with the whole message', async () => {
      const started = Date.now();
      const res = await request(port, '/loop', 20000);
      const ms = Date.now() - started;
      assert.strictEqual(res.status, 200);
      const body = JSON.parse(res.body);
      assert.strictEqual(body.kind, 'timeout');
      assert.strictEqual(body.hasMsgId, true);
      assert.strictEqual(body.hasRes, true);
      assert.ok(ms < 10000, `killed quickly (${ms} ms)`);
    });
  } finally {
    await stop();
  }

  console.log(`\n${passed} passed, ${failures.length} failed`);
  if (failures.length) {
    for (const f of failures) console.error(`\nFAILED: ${f.name}\n${f.err && f.err.stack ? f.err.stack : f.err}`);
    return 1;
  }
  return 0;
}

main()
  .then((code) => process.exit(code))
  .catch((err) => {
    console.error(err && err.stack ? err.stack : err);
    process.exit(1);
  });
