'use strict';

/**
 * The execution engine.
 *
 * Node-RED is single threaded: anything CPU bound in-process (like a `while`
 * loop in a Function node) freezes *every* flow. This module therefore never
 * evaluates Arturo inside the Node-RED process. Each message is handed to a
 * short lived Arturo child process:
 *
 *    write __nr_in.json  →  spawn arturo __nr_main.art  →  read __nr_out.json
 *
 * Everything (temp files, spawning, waiting, cleanup) is asynchronous, so the
 * Node-RED event loop stays free while scripts run, and several scripts can run
 * genuinely in parallel. A watchdog kills runaway scripts, and a parse-error
 * detector kills the runtime early (the Arturo VM can hang after a syntax
 * error instead of exiting).
 */

const fs = require('fs');
const fsp = fs.promises;
const os = require('os');
const path = require('path');
const { spawn } = require('child_process');
const { buildScript, IN_FILE, OUT_FILE, SCRIPT_FILE } = require('./wrapper');

const MAX_STREAM = 1024 * 1024; // keep at most 1 MB of stdout/stderr per run

class ArturoRunError extends Error {
  constructor(kind, summary, extra = {}) {
    super(summary);
    this.name = 'ArturoRunError';
    this.kind = kind; // 'binary' | 'timeout' | 'syntax' | 'runtime' | 'output' | 'internal'
    this.summary = summary;
    Object.assign(this, extra);
  }
}

function stripAnsi(text) {
  // eslint-disable-next-line no-control-regex
  return String(text || '').replace(/\u001b\[[0-9;]*m/g, '').replace(/\r/g, '');
}

function killTree(child) {
  if (!child || child.killed || !child.pid) return;
  if (process.platform === 'win32') {
    try {
      spawn('taskkill', ['/pid', String(child.pid), '/T', '/F'], {
        stdio: 'ignore',
        windowsHide: true,
        detached: true,
      }).unref();
    } catch (err) {
      /* ignore */
    }
    try {
      child.kill('SIGKILL');
    } catch (err) {
      /* ignore */
    }
    return;
  }
  // the child was spawned detached, so it leads its own process group
  try {
    process.kill(-child.pid, 'SIGKILL');
  } catch (err) {
    try {
      child.kill('SIGKILL');
    } catch (err2) {
      /* ignore */
    }
  }
}

function buildSnippet(userCode, line, context = 2) {
  if (!line || !userCode) return '';
  const lines = String(userCode).split(/\r?\n/);
  if (line < 1 || line > lines.length) return '';
  const from = Math.max(1, line - context);
  const to = Math.min(lines.length, line + context);
  const width = String(to).length;
  const out = [];
  for (let i = from; i <= to; i++) {
    const marker = i === line ? '►' : ' ';
    out.push(`${marker} ${String(i).padStart(width)} │ ${lines[i - 1]}`);
  }
  return out.join('\n');
}

/**
 * Turn the Arturo runtime's boxed error output into something useful.
 */
function analyzeError(rawStderr, opts = {}) {
  const lineOffset = opts.lineOffset || 0;
  const userCode = opts.userCode || '';
  const text = stripAnsi(rawStderr);

  const headerMatch = text.match(/[╡|]\s*([A-Za-z][A-Za-z0-9 _-]*Error)\s*[╞|]/);
  const name = headerMatch ? headerMatch[1].trim() : 'Error';

  let body = '';
  if (headerMatch) {
    const after = text.slice(text.indexOf(headerMatch[0]) + headerMatch[0].length);
    const candidates = after
      .split('\n')
      .map((l) => l.trim())
      .filter((l) => l && !/^[═╞╡│┃─\s]*(<script>[═\s]*)?$/.test(l));
    body = (candidates[0] || '').replace(/^[│┃|]\s*/, '');
  }
  if (!body) {
    // fall back to the first non-empty, non-decorative line of the whole dump
    body =
      text
        .split('\n')
        .map((l) => l.trim())
        .filter((l) => l && !/^[═╞╡│┃─\s]*(<script>[═\s]*)?$/.test(l))[0] || '';
  }

  // A syntax error reports the offending code instead of a message; the
  // "Issue found when trying to parse" line is the useful bit.
  const issueMatch = text.match(/Issue found when trying to parse:\s*\n\s*(.+)/);
  if (issueMatch) body = `${body} ${issueMatch[1].trim()}`.trim();
  const missingMatch = text.match(/Missing:\s*\n\s*(.+)/);
  if (missingMatch) body = `${body} (missing: ${missingMatch[1].trim().replace(/`/g, '')})`.trim();

  const lineMatch = text.match(/\bLine:\s*(\d+)/);
  const rawLine = lineMatch ? parseInt(lineMatch[1], 10) : null;
  const line = rawLine ? rawLine - lineOffset : null;
  const validLine = line !== null && line >= 1 && line <= String(userCode).split('\n').length ? line : null;

  return {
    name,
    message: body || name,
    line: validLine,
    snippet: buildSnippet(userCode, validLine),
    details: text.trim(),
  };
}

function spawnRun({ binary, cwd, scriptFile, timeout, env, onSpawn }) {
  return new Promise((resolve) => {
    const posix = process.platform !== 'win32';
    let child;
    try {
      child = spawn(binary, ['--no-color', scriptFile], {
        cwd,
        stdio: ['ignore', 'pipe', 'pipe'],
        detached: posix,
        windowsHide: true,
        env: env || process.env,
      });
    } catch (err) {
      let resolveOut;
      resolveOut = { spawnError: err.message, code: null };
      resolve(resolveOut);
      return;
    }

    if (onSpawn) {
      try {
        onSpawn(child);
      } catch (err) {
        /* ignore */
      }
    }

    let stdout = '';
    let stderr = '';
    let timedOut = false;
    let aborted = null;
    let spawnError = null;
    let done = false;
    let abortTimer = null;

    // timeout 0 (or less) = no watchdog at all
    const timer =
      timeout > 0
        ? setTimeout(() => {
            timedOut = true;
            killTree(child);
          }, timeout)
        : null;

    const settle = (result) => {
      if (done) return;
      done = true;
      if (timer) clearTimeout(timer);
      if (abortTimer) clearTimeout(abortTimer);
      resolve(Object.assign({ stdout, stderr, timedOut, aborted, spawnError }, result));
    };

    child.stdout.on('data', (chunk) => {
      if (stdout.length < MAX_STREAM) stdout += chunk.toString();
    });

    child.stderr.on('data', (chunk) => {
      if (stderr.length < MAX_STREAM) stderr += chunk.toString();
      // The Arturo VM can hang forever after a parse error - bail out early so
      // the user sees the syntax error immediately instead of after the timeout.
      if (!aborted && !timedOut && /(Syntax|Parse) Error|Unable to parse/i.test(stderr)) {
        aborted = 'syntax';
        abortTimer = setTimeout(() => killTree(child), 150);
        abortTimer.unref && abortTimer.unref();
      }
    });

    child.on('error', (err) => {
      spawnError = err.message;
      settle({ code: null, signal: null });
    });

    child.on('close', (code, signal) => {
      settle({ code, signal });
    });
  });
}

/**
 * Run Arturo code in an isolated child process.
 *
 * @param {object} options
 * @param {string} options.binary      path to the arturo executable
 * @param {string} options.code        the user's Arturo source
 * @param {object} options.input       JSON-safe dictionary exposed to the script
 * @param {number} [options.timeout]   ms before the script is killed (0 = no limit)
 * @param {string} [options.cwd]       working directory (defaults to a temp dir)
 * @param {object} [options.env]
 * @param {string} [options.nodeId]
 * @param {Function} [options.onSpawn] called with the child process
 * @returns {Promise<{out: object, stdout: string, stderr: string, durationMs: number}>}
 */
async function runArturo(options) {
  const {
    binary,
    code,
    input,
    timeout = 0,
    cwd,
    env,
    nodeId,
    onSpawn,
  } = options;

  const started = Date.now();
  const dir = await fsp.mkdtemp(path.join(os.tmpdir(), 'node-red-arturo-'));

  try {
    const inPath = path.join(dir, IN_FILE);
    const outPath = path.join(dir, OUT_FILE);
    const scriptPath = path.join(dir, SCRIPT_FILE);
    const script = buildScript(code, { nodeId, inPath, outPath });

    await fsp.writeFile(inPath, JSON.stringify(input === undefined ? {} : input), 'utf8');
    await fsp.writeFile(scriptPath, script.source, 'utf8');

    // a custom working directory lets scripts use relative paths; the
    // generated files are always referenced absolutely
    const workdir = cwd && String(cwd).trim() ? String(cwd).trim() : dir;
    const run = await spawnRun({
      binary,
      cwd: workdir,
      scriptFile: scriptPath,
      timeout,
      env,
      onSpawn,
    });

    const durationMs = Date.now() - started;

    if (run.spawnError) {
      throw new ArturoRunError('binary', `Cannot start Arturo (${binary}): ${run.spawnError}`, {
        binary,
        stderr: run.stderr,
        stdout: run.stdout,
        durationMs,
      });
    }

    if (run.timedOut) {
      throw new ArturoRunError(
        'timeout',
        `Arturo script did not finish within ${timeout} ms and was killed (infinite loop, or waiting for input?)`,
        { stdout: run.stdout, stderr: stripAnsi(run.stderr), durationMs, timeout }
      );
    }

    if (run.code !== 0 || run.aborted) {
      const info = analyzeError(run.stderr, { lineOffset: script.lineOffset, userCode: code });
      const kind = run.aborted === 'syntax' || /Syntax Error/i.test(info.name) ? 'syntax' : 'runtime';
      const where = info.line ? ` (line ${info.line})` : '';
      const summary = `Arturo ${info.name}: ${info.message}${where}`;
      throw new ArturoRunError(kind, summary, {
        arturoName: info.name,
        arturoMessage: info.message,
        line: info.line,
        snippet: info.snippet,
        details: info.details,
        stdout: run.stdout,
        stderr: stripAnsi(run.stderr),
        exitCode: run.code,
        durationMs,
      });
    }

    let raw;
    try {
      raw = await fsp.readFile(outPath, 'utf8');
    } catch (err) {
      throw new ArturoRunError(
        'output',
        'The Arturo script finished but produced no result (did it call exit?)',
        { stdout: run.stdout, stderr: stripAnsi(run.stderr), durationMs }
      );
    }

    let out;
    try {
      out = JSON.parse(raw);
    } catch (err) {
      throw new ArturoRunError('output', 'Could not parse the result produced by the Arturo script', {
        details: raw.slice(0, 4096),
        stdout: run.stdout,
        durationMs,
      });
    }

    return { out, stdout: run.stdout, stderr: stripAnsi(run.stderr), durationMs };
  } finally {
    fsp.rm(dir, { recursive: true, force: true }).catch(() => {});
  }
}

module.exports = { runArturo, analyzeError, ArturoRunError, stripAnsi, buildSnippet, killTree };
