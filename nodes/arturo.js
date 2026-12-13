'use strict';

/**
 * node-red-contrib-arturo — run Arturo code as a drop-in replacement for the
 * `function` node, without ever blocking the Node-RED event loop.
 *
 * Every incoming message is executed in a separate Arturo child process, so:
 *   • a slow / looping script cannot freeze other flows,
 *   • several scripts really do run in parallel,
 *   • a crash cannot take Node-RED down,
 *   • a watchdog can kill scripts that run for too long.
 */

const { runArturo, ArturoRunError, killTree } = require('../lib/runner');
const { detectBinary } = require('../lib/binary');
const { encode, decode, SKIP } = require('../lib/serialize');
const { normalizeMessage, restoreOpaque, snapshotRequest, snapshotResponse } = require('../lib/message');
const Limiter = require('../lib/limiter');

// 0 = no watchdog: the script may run as long as it needs.
const DEFAULT_TIMEOUT = 0;

module.exports = function (RED) {
  function ArturoNode(config) {
    RED.nodes.createNode(this, config);
    const node = this;

    node.code = config.code || '';
    // 0 (the default) disables the watchdog; negative / invalid values do too.
    const configuredTimeout = parseInt(config.timeout, 10);
    node.timeout =
      Number.isFinite(configuredTimeout) && configuredTimeout > 0 ? configuredTimeout : DEFAULT_TIMEOUT;
    node.maxConcurrent = Math.max(0, parseInt(config.maxConcurrent, 10) || 0);
    node.binaryPath = String(config.binaryPath || '').trim();
    node.workdir = String(config.workdir || '').trim();
    node.enableContext = !(config.enableContext === false || config.enableContext === 'false');
    node.showStatus = config.showStatus === true || config.showStatus === 'true';
    node.logPrint = !(config.logPrint === false || config.logPrint === 'false');

    const limiter = new Limiter(node.maxConcurrent);
    const children = new Set();
    const statusTimers = new Set();
    let closing = false;
    let binaryLogged = false;

    // ---------------------------------------------------------------- helpers

    const maybe = (v) => (v && typeof v.then === 'function' ? v : Promise.resolve(v));

    function setStatus(status) {
      if (closing) return;
      try {
        node.status(status);
      } catch (err) {
        /* ignore */
      }
    }

    function okStatus(durationMs) {
      if (!node.showStatus || closing) return;
      setStatus({ fill: 'green', shape: 'dot', text: `${durationMs} ms` });
      const timer = setTimeout(() => {
        statusTimers.delete(timer);
        setStatus({});
      }, 1500);
      if (timer.unref) timer.unref();
      statusTimers.add(timer);
    }

    function clearStatus() {
      statusTimers.forEach((t) => clearTimeout(t));
      statusTimers.clear();
      setStatus({});
    }

    async function snapshotContext(ctx) {
      const out = {};
      let keys = [];
      try {
        keys = await maybe(ctx.keys());
      } catch (err) {
        return out;
      }
      if (!Array.isArray(keys)) return out;
      for (const key of keys) {
        try {
          const value = await maybe(ctx.get(key));
          if (value === undefined) continue;
          const enc = encode(value, String(key));
          if (enc.value !== SKIP) out[key] = enc.value;
        } catch (err) {
          /* a single bad context value must not break the run */
        }
      }
      return out;
    }

    async function writeContext(ctx, toSet, toUnset) {
      if (toSet && typeof toSet === 'object' && !Array.isArray(toSet)) {
        for (const key of Object.keys(toSet)) {
          await maybe(ctx.set(key, decode(toSet[key])));
        }
      }
      if (Array.isArray(toUnset)) {
        for (const key of toUnset) {
          if (typeof key === 'string' && key) await maybe(ctx.set(key, undefined));
        }
      }
    }

    // A clone that NEVER shrinks the message down to its payload: the error
    // branch must still emit a complete message object.
    function cloneMessage(msg) {
      if (msg !== null && typeof msg === 'object' && RED.util && typeof RED.util.cloneMessage === 'function') {
        try {
          return RED.util.cloneMessage(msg);
        } catch (err) {
          /* fall through */
        }
      }
      if (msg !== null && typeof msg === 'object') {
        try {
          return JSON.parse(JSON.stringify(msg));
        } catch (err) {
          /* circular / non-JSON message: keep every top level key */
        }
        try {
          return Object.assign({}, msg);
        } catch (err) {
          /* fall through */
        }
      }
      return { payload: msg === undefined || msg === null ? undefined : msg };
    }

    function outputCount() {
      const n = parseInt(node.outputs, 10);
      return Number.isFinite(n) && n > 0 ? n : 2;
    }

    function toNodeError(err) {
      if (err instanceof ArturoRunError) {
        const e = new Error(err.summary + (err.snippet ? '\n' + err.snippet : ''));
        e.name = err.kind === 'timeout' ? 'ArturoTimeout' : 'ArturoError';
        e.arturo = {
          kind: err.kind,
          line: err.line === undefined ? null : err.line,
          message: err.arturoMessage || err.summary,
          snippet: err.snippet || '',
          details: err.details || '',
          stdout: err.stdout || '',
          stderr: err.stderr || '',
        };
        return e;
      }
      if (err instanceof Error) return err;
      return new Error(String(err));
    }

    function shortErrorText(err) {
      if (err instanceof ArturoRunError) {
        if (err.kind === 'timeout') return 'timeout';
        if (err.kind === 'binary') return 'no runtime';
        const name = (err.arturoName || 'error').replace(/\s*Error$/i, '').toLowerCase();
        return err.line ? `${name} · line ${err.line}` : name;
      }
      return 'error';
    }

    // ------------------------------------------------------------ execution

    async function execute(msg) {
      const binary = await detectBinary(node.binaryPath);
      if (!binaryLogged) {
        binaryLogged = true;
        node.log(`using Arturo ${binary.version} (${binary.source}) at ${binary.path}`);
      }

      const encMsg = encode(msg, 'msg');
      if (encMsg.warnings.length) {
        for (const w of encMsg.warnings) node.debug(w);
      }

      // msg.req / msg.res are live objects & streams: hand Arturo a plain
      // snapshot, and put the real objects back on the outgoing message.
      if (encMsg.value && typeof encMsg.value === 'object' && !Array.isArray(encMsg.value)) {
        const reqSnapshot = snapshotRequest(msg && msg.req);
        if (reqSnapshot) encMsg.value.req = reqSnapshot;
        const resSnapshot = snapshotResponse(msg && msg.res);
        if (resSnapshot) encMsg.value.res = resSnapshot;
      }

      let flowSnapshot = {};
      let globalSnapshot = {};
      if (node.enableContext) {
        const ctx = node.context();
        flowSnapshot = await snapshotContext(ctx.flow);
        globalSnapshot = await snapshotContext(ctx.global);
      }

      const result = await runArturo({
        binary: binary.path,
        code: node.code,
        input: {
          msg: encMsg.value,
          flow: flowSnapshot,
          global: globalSnapshot,
          node: { id: node.id, name: node.name || '', type: node.type },
        },
        timeout: node.timeout,
        cwd: node.workdir,
        nodeId: node.id,
        onSpawn: (child) => {
          children.add(child);
          child.on('close', () => children.delete(child));
        },
      });

      return { result, encMsg };
    }

    // ---------------------------------------------------------------- input

    node.on('input', function (msg, send, done) {
      const sendFn = typeof send === 'function' ? send : function () { node.send.apply(node, arguments); };
      const hasDone = typeof done === 'function';
      const doneFn = hasDone ? done : function () {};
      // Node-RED treats done(err) like node.error(err, msg) - report once.
      const reportError = (err) => {
        if (hasDone) doneFn(err);
        else node.error(err, msg);
      };

      if (closing) {
        doneFn();
        return;
      }

      if (node.showStatus) setStatus({ fill: 'blue', shape: 'dot', text: 'running' });

      limiter
        .acquire()
        .then(() => execute(msg))
        .then(async ({ result, encMsg }) => {
          const out = result.out || {};

          // `return <value>` (like a function node) wins over msg; it is absent
          // when the script did not return anything.
          const returned = out.returned;
          const hasReturn = !!(returned && typeof returned === 'object' && returned.has === true);
          const resultValue = hasReturn ? returned.value : out.msg;

          if (node.logPrint && result.stdout && result.stdout.trim()) {
            node.log(result.stdout.replace(/\s+$/, ''));
          }

          if (node.enableContext) {
            const ctx = node.context();
            try {
              await writeContext(ctx.flow, out.flowSet, out.flowUnset);
              await writeContext(ctx.global, out.globalSet, out.globalUnset);
            } catch (err) {
              node.warn(`could not write context: ${err.message}`);
            }
          }

          const count = outputCount();
          const groups = [];
          for (let i = 0; i < count; i++) groups.push([]);

          const sends = Array.isArray(out.sends) ? out.sends : [];
          if (sends.length) {
            for (const entry of sends) {
              if (!entry || typeof entry !== 'object') continue;
              let port = parseInt(entry.port, 10);
              if (!Number.isFinite(port) || port < 0) port = 0;
              if (port >= count) {
                node.warn(`sends entry asked for output ${port + 1}, but the node only has ${count} outputs — sending on output 1`);
                port = 0;
              }
              const m = normalizeMessage(entry.msg, encMsg.value, msg);
              if (m) groups[port].push(restoreOpaque(m, msg, encMsg.badKeys));
            }
          } else {
            const m = normalizeMessage(resultValue, encMsg.value, msg);
            if (m) groups[0].push(restoreOpaque(m, msg, encMsg.badKeys));
          }

          const hasContent = groups.some((g) => g.length);
          if (hasContent) {
            try {
              sendFn(groups);
            } catch (err) {
              doneFn(err);
              return;
            }
          }

          if (node.showStatus) okStatus(result.durationMs);
          else setStatus({});
          doneFn();
        })
        .catch((err) => {
          const nodeErr = toNodeError(err);

          if (err instanceof ArturoRunError && node.logPrint && err.stdout && err.stdout.trim()) {
            node.log(err.stdout.replace(/\s+$/, ''));
          }

          setStatus({ fill: 'red', shape: 'dot', text: shortErrorText(err) });

          // Send the error message *before* reporting the error, so that a
          // Catch node (done(err) / node.error) always runs after output 2 has
          // been produced.
          const count = outputCount();
          if (count > 1) {
            // cloneMessage keeps every field; restoreOpaque puts the live
            // msg.req / msg.res back so `http response` keeps working.
            const errMsg = restoreOpaque(cloneMessage(msg), msg, []);
            errMsg.error = {
              source: 'arturo',
              kind: err && err.kind ? err.kind : err && err.code === 'ARTURO_BINARY_ERROR' ? 'binary' : 'internal',
              message: err && err.summary ? err.summary : String(err && err.message ? err.message : err),
              line: err && err.line !== undefined ? err.line : null,
              snippet: err && err.snippet ? err.snippet : '',
              details: err && err.details ? err.details : '',
              stdout: err && err.stdout ? err.stdout : '',
            };
            const groups = [];
            for (let i = 0; i < count; i++) groups.push([]);
            groups[1].push(errMsg);
            try {
              sendFn(groups);
            } catch (e) {
              /* ignore */
            }
          }

          reportError(nodeErr);
        })
        .finally(() => {
          limiter.release();
        });
    });

    node.on('close', function (removed, done) {
      closing = true;
      statusTimers.forEach((t) => clearTimeout(t));
      statusTimers.clear();
      for (const child of children) killTree(child);
      children.clear();
      try {
        node.status({});
      } catch (err) {
        /* ignore */
      }
      done();
    });
  }

  RED.nodes.registerType('arturo', ArturoNode);

  // Small admin endpoint used by the editor's "test runtime" button.
  RED.httpAdmin.get('/arturo-runtime', RED.auth.needsPermission('flows.read'), async function (req, res) {
    try {
      const info = await detectBinary(req.query.path || '');
      res.json({ ok: true, path: info.path, version: info.version, source: info.source });
    } catch (err) {
      res.json({ ok: false, error: err.message, attempted: (err.details || []).map((a) => `${a.source}: ${a.error}`) });
    }
  });
};
