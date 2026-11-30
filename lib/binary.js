'use strict';

/**
 * Locate and verify an Arturo runtime.
 *
 * This package does NOT ship an Arturo binary and never downloads one - it
 * uses the Arturo you already have. Search order:
 *
 *   1. the path configured on the node (absolute path, or a command name)
 *   2. the ARTURO_BIN environment variable
 *   3. `arturo` on the PATH
 *   4. a couple of well-known install locations (the official installer uses
 *      ~/.arturo/bin, which is not always on the PATH of a service/daemon)
 *
 * Every candidate is probed with `<binary> --version` asynchronously, so the
 * Node-RED event loop is never blocked.
 */

const fs = require('fs');
const path = require('path');
const os = require('os');
const { spawn } = require('child_process');

const PROBE_TIMEOUT = 8000;
const cache = new Map(); // configured path -> Promise<info>

class ArturoBinaryError extends Error {
  constructor(message, details) {
    super(message);
    this.name = 'ArturoBinaryError';
    this.code = 'ARTURO_BINARY_ERROR';
    this.details = details;
  }
}

function wellKnownPaths() {
  const home = os.homedir();
  const list = [
    path.join(home, '.arturo', 'bin', 'arturo'),
    path.join(home, '.local', 'bin', 'arturo'),
  ];
  if (process.platform === 'win32') {
    list.push(path.join(home, 'AppData', 'Local', 'arturo', 'arturo.exe'));
  }
  if (process.platform === 'darwin') {
    list.push('/opt/homebrew/bin/arturo', '/usr/local/bin/arturo');
  }
  if (process.platform === 'linux') {
    list.push('/usr/local/bin/arturo', '/usr/bin/arturo');
  }
  return list;
}

function makeExecutable(file) {
  if (process.platform === 'win32') return;
  try {
    fs.accessSync(file, fs.constants.X_OK);
  } catch (err) {
    try {
      fs.chmodSync(file, 0o755);
    } catch (err2) {
      /* ignore - the probe below reports the real problem */
    }
  }
}

/** Run `<binary> --version`. Resolves to {ok, version} / {ok:false, error}. Never throws. */
function probe(binary) {
  return new Promise((resolve) => {
    let child;
    try {
      child = spawn(binary, ['--version'], {
        stdio: ['ignore', 'pipe', 'pipe'],
        windowsHide: true,
      });
    } catch (err) {
      resolve({ ok: false, error: err.message });
      return;
    }
    let out = '';
    let err = '';
    let settled = false;
    const finish = (result) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      try {
        child.kill('SIGKILL');
      } catch (e) {
        /* ignore */
      }
      resolve(result);
    };
    const timer = setTimeout(() => finish({ ok: false, error: 'timeout while running --version' }), PROBE_TIMEOUT);

    child.stdout.on('data', (d) => {
      if (out.length < 8192) out += d.toString();
    });
    child.stderr.on('data', (d) => {
      if (err.length < 8192) err += d.toString();
    });
    child.on('error', (e) => finish({ ok: false, error: e.code === 'ENOENT' ? 'not found' : e.message }));
    child.on('close', (code) => {
      const text = (out + '\n' + err).trim();
      const version = (text.match(/\barturo\s+([0-9][^\s)]*)/i) || [])[1] || text.split('\n')[0];
      if (code === 0 && /arturo/i.test(text)) {
        finish({ ok: true, version: version || 'unknown', raw: text });
      } else {
        finish({ ok: false, error: text || `exit code ${code}` });
      }
    });
  });
}

/** Resolve the real path of a bare command name so the node can show it. */
function resolveOnPath(command) {
  const dirs = (process.env.PATH || '').split(path.delimiter).filter(Boolean);
  const names =
    process.platform === 'win32'
      ? [command, command + '.exe', command + '.cmd', command + '.bat']
      : [command];
  for (const dir of dirs) {
    for (const name of names) {
      const candidate = path.join(dir, name);
      try {
        const stat = fs.statSync(candidate);
        if (stat.isFile()) return candidate;
      } catch (err) {
        /* keep looking */
      }
    }
  }
  return null;
}

async function tryPathCandidate(displayPath, realPath, source) {
  if (realPath) {
    if (!fs.existsSync(realPath)) return { ok: false, error: 'file not found' };
    makeExecutable(realPath);
  }
  const res = await probe(realPath || displayPath);
  if (!res.ok) return { ok: false, error: res.error };
  return { ok: true, path: realPath || displayPath, version: res.version, source };
}

/**
 * Resolve an Arturo binary. Results (including failures) are cached per
 * configured-path value; failures are evicted so a retry works after the user
 * installs Arturo or fixes the path.
 *
 * @param {string} [configuredPath]
 * @returns {Promise<{path:string, version:string, source:string}>}
 */
function detectBinary(configuredPath) {
  const key = configuredPath || '';
  if (cache.has(key)) return cache.get(key);

  const promise = (async () => {
    const attempted = [];
    const candidates = [];

    const configured = (configuredPath || '').trim();
    if (configured) {
      candidates.push({
        display: configured,
        real: path.isAbsolute(configured) || configured.includes(path.sep) ? configured : resolveOnPath(configured) || configured,
        source: 'node setting',
      });
    } else {
      const envPath = (process.env.ARTURO_BIN || '').trim();
      if (envPath) {
        candidates.push({
          display: envPath,
          real: path.isAbsolute(envPath) || envPath.includes(path.sep) ? envPath : resolveOnPath(envPath) || envPath,
          source: 'ARTURO_BIN',
        });
      }
      candidates.push({ display: 'arturo', real: resolveOnPath('arturo'), source: 'PATH' });
      for (const known of wellKnownPaths()) {
        if (fs.existsSync(known)) candidates.push({ display: known, real: known, source: 'well-known location' });
      }
    }

    for (const candidate of candidates) {
      if (!candidate.real) {
        attempted.push({ source: candidate.source, path: candidate.display, error: 'not found' });
        continue;
      }
      const res = await tryPathCandidate(candidate.display, candidate.real, candidate.source);
      if (res.ok) return res;
      attempted.push({ source: candidate.source, path: candidate.real, error: res.error });
    }

    const tried = attempted.map((a) => `  • ${a.source}: ${a.path} → ${a.error}`).join('\n');
    const message =
      'No Arturo runtime found. This node does not bundle or download Arturo - install it, or point the node at it.\n' +
      '\n' +
      'Install it (any one of these):\n' +
      '  • curl -sSL https://get.arturo-lang.io | sh          (Linux/macOS)\n' +
      '  • brew install arturo                                 (macOS)\n' +
      '  • yay -S arturo                                       (Arch Linux)\n' +
      '  • prebuilt binaries: https://github.com/arturo-lang/arturo/releases\n' +
      '\n' +
      'Then either put `arturo` on the PATH of the Node-RED process, or set the\n' +
      'node\'s "Arturo binary" field / the ARTURO_BIN environment variable to the\n' +
      'absolute path of the executable.\n' +
      '\n' +
      'Tried:\n' +
      (tried || '  (nothing)');

    throw new ArturoBinaryError(message, attempted);
  })();

  cache.set(key, promise);
  promise.catch(() => cache.delete(key));
  return promise;
}

function clearCache() {
  cache.clear();
}

module.exports = { detectBinary, clearCache, probe, ArturoBinaryError, resolveOnPath, wellKnownPaths };
