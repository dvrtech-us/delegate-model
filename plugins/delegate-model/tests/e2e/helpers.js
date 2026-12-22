'use strict';

/**
 * Shared set-up for the e2e tests. Every run gets a fake HOME and a clean environment, and the four preset
 * program names are mock shims placed first on PATH, so a real agent is never started.
 */

const assert = require('node:assert');
const { spawn, spawnSync, execFileSync } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { resolveSandbox } = require('../../scripts/core/sandbox');

const PLUGIN = path.join(__dirname, '..', '..');
const DELEGATE = path.join(PLUGIN, 'scripts', 'delegate.js');
const ACP = path.join(PLUGIN, 'scripts', 'acp.js');
const MOCK = path.join(PLUGIN, 'tests', 'mocks', 'mock-acp-agent.js');
const SHIMS = ['codex-acp', 'claude-agent-acp', 'opencode', 'grok', 'mock-acp-agent'];

const KEYS_1_0 = [
  'ok', 'backend', 'mode', 'model', 'cwd', 'worktree', 'command', 'exitCode', 'timedOut', 'durationMs', 'text',
  'textTruncated', 'textFile', 'sessionId', 'usage', 'costUsd', 'emptyRetried', 'sessionRetried', 'gitStatus',
  'stderrTail', 'rawLog', 'error',
];
const KEYS_2_0 = ['schemaVersion', 'sandbox', 'permissions', 'changes', 'warnings', 'agentInfo'];

const bwrapSkip = (() => {
  if (process.platform !== 'linux') return 'bwrap needs Linux';
  const r = resolveSandbox({ requested: 'bwrap', preset: { native: null }, mode: 'read', cwd: '/', env: process.env });
  return r.ok ? false : r.error.message;
})();
const posixSkip = process.platform === 'win32' ? 'needs POSIX shims and process groups' : false;

const made = [];
process.on('exit', () => {
  for (const d of made) fs.rmSync(d, { recursive: true, force: true });
});

function tmp(prefix) {
  const d = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
  made.push(d);
  return d;
}

/** One isolated world. `repo` is a git repository with one commit unless git is false. */
function world({ git = true } = {}) {
  const root = tmp('dm-e2e-');
  const bin = tmp('dm-bin-');
  for (const name of SHIMS) {
    fs.writeFileSync(path.join(bin, name), `#!${process.execPath}\nrequire(${JSON.stringify(MOCK)});\n`, { mode: 0o755 });
  }
  const home = path.join(root, 'home');
  const repo = path.join(root, 'repo');
  const data = path.join(root, 'data');
  fs.mkdirSync(home);
  fs.mkdirSync(repo);
  const env = {
    PATH: [bin, '/usr/bin', '/bin'].join(path.delimiter),
    HOME: home,
    CLAUDE_PLUGIN_DATA: data,
    DELEGATE_NO_EXTRA_BIN_DIRS: '1',
    GIT_CONFIG_NOSYSTEM: '1',
    GIT_CONFIG_GLOBAL: '/dev/null',
    GIT_AUTHOR_NAME: 't',
    GIT_AUTHOR_EMAIL: 't@example.invalid',
    GIT_COMMITTER_NAME: 't',
    GIT_COMMITTER_EMAIL: 't@example.invalid',
  };
  const w = { root, bin, home, repo, data, env, runs: path.join(data, 'runs'), marker: path.join(root, 'spawned') };
  w.git = (...args) => execFileSync('git', ['-C', repo, ...args], { encoding: 'utf8', env, stdio: ['ignore', 'pipe', 'pipe'] });
  if (git) {
    w.git('init', '-q', '-b', 'main');
    fs.writeFileSync(path.join(repo, 'a.txt'), 'a\n');
    w.git('add', '-A');
    w.git('commit', '-qm', 'init');
  }
  return w;
}

/** Start node on a script; resolves with {code, stdout, stderr}. The child is exposed as `.child`. */
function exec(w, script, args, { mock, env } = {}) {
  const childEnv = Object.assign({}, w.env, env, mock ? { MOCK_CONFIG: JSON.stringify(mock) } : null);
  const child = spawn(process.execPath, [script, ...args], { env: childEnv, stdio: ['ignore', 'pipe', 'pipe'] });
  let stdout = '';
  let stderr = '';
  child.stdout.setEncoding('utf8').on('data', (s) => (stdout += s));
  child.stderr.setEncoding('utf8').on('data', (s) => (stderr += s));
  const guard = setTimeout(() => child.kill('SIGKILL'), 30000);
  const done = new Promise((resolve) => {
    child.on('close', (code, signal) => {
      clearTimeout(guard);
      resolve({ code, signal, stdout, stderr });
    });
  });
  done.child = child;
  return done;
}

/** Every envelope must carry every key, and ok must mean exit 0. */
function checkEnvelope(r) {
  let e;
  try {
    e = JSON.parse(r.stdout);
  } catch {
    assert.fail(`no JSON envelope (exit ${r.code} ${r.signal}): ${r.stdout}\n${r.stderr}`);
  }
  for (const key of KEYS_1_0.concat(KEYS_2_0)) assert.ok(Object.prototype.hasOwnProperty.call(e, key), `envelope lacks ${key}`);
  assert.strictEqual(e.schemaVersion, 2);
  assert.strictEqual(e.ok, r.code === 0, `ok=${e.ok} but exit ${r.code}: ${JSON.stringify(e.error)}`);
  assert.strictEqual(e.ok, e.error === null);
  assert.ok(Array.isArray(e.permissions) && Array.isArray(e.warnings) && Array.isArray(e.command));
  return e;
}

/** delegate.js <agent> --mode M --cwd repo ...; returns {code, e}. */
async function delegate(w, agent, { mode = 'read', cwd, args = [], brief = 'do the task', mock, env, script = DELEGATE } = {}) {
  const argv = (script === ACP ? [] : [agent]).concat(['--mode', mode, '--cwd', cwd || w.repo], args);
  if (brief !== null) argv.push('--', brief);
  const r = await exec(w, script, argv, { mock, env });
  return { code: r.code, stdout: r.stdout, stderr: r.stderr, e: checkEnvelope(r) };
}

/** What the client wrote to the agent, from the run's raw log. */
function sent(e) {
  return fs
    .readFileSync(e.rawLog, 'utf8')
    .split('\n')
    .filter((l) => l.startsWith('[stdin] '))
    .map((l) => JSON.parse(l.slice(8)));
}
const methods = (e) => sent(e).map((m) => m.method).filter(Boolean);

function runDirs(w) {
  return fs.existsSync(w.runs) ? fs.readdirSync(w.runs).sort() : [];
}

function alive(pid) {
  try {
    process.kill(pid, 0);
  } catch {
    return false;
  }
  // A killed process nobody has reaped yet is not running.
  const stat = spawnSync('ps', ['-o', 'stat=', '-p', String(pid)], { encoding: 'utf8' });
  return !String(stat.stdout).trim().startsWith('Z');
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function until(fn, ms = 5000) {
  const end = Date.now() + ms;
  while (!fn()) {
    if (Date.now() > end) return false;
    await sleep(20);
  }
  return true;
}

module.exports = {
  ACP, DELEGATE, MOCK, bwrapSkip, posixSkip, world, exec, delegate, checkEnvelope, sent, methods, runDirs, alive, sleep, until, tmp,
};
