'use strict';

/** Run records: private folders and files, with old ones pruned. */

const fs = require('fs');
const os = require('os');
const path = require('path');
const lib = require('../lib');

const DEFAULT_KEEP = 50;
const NAME_RE = /^\d{8}T\d{6}Z-[a-z0-9-]+-[0-9a-f]{6}$/;
const UNFINISHED_MS = 24 * 3600 * 1000;

function runsRoot(env) {
  const data = env.CLAUDE_PLUGIN_DATA || path.join(os.homedir(), '.claude', 'plugins', 'data', 'delegate-model');
  return path.join(data, 'runs');
}

function writePrivate(file, content) {
  fs.rmSync(file, { force: true }); // replaces a link instead of writing through it
  fs.writeFileSync(file, content, { mode: 0o600, flag: 'wx' });
}

function folderId(dir) {
  const st = fs.statSync(dir, { bigint: true });
  return `${st.dev}:${st.ino}`;
}

function isIntact(run) {
  try {
    return folderId(run.dir) === run.id;
  } catch {
    return false;
  }
}

/**
 * A link in place of --run-dir, or on the way to it inside cwd, may have been left by an earlier run to make this
 * one write somewhere else. Returns what is wrong, or null.
 */
function runDirProblem(runDir, cwd) {
  if (!runDir) return null;
  const dir = path.resolve(runDir);
  const st = fs.lstatSync(dir, { throwIfNoEntry: false });
  if (st && st.isSymbolicLink()) return '--run-dir is a symbolic link';
  let existing = dir;
  while (!fs.existsSync(existing) && path.dirname(existing) !== existing) existing = path.dirname(existing);
  const inside = (p, root) => p === root || p.startsWith(root + path.sep);
  const real = fs.realpathSync(cwd);
  const claimed = inside(dir, path.resolve(cwd)) || inside(dir, real);
  return claimed && !inside(fs.realpathSync(existing), real) ? '--run-dir leads out of --cwd through a symbolic link' : null;
}

function createRun({ name, runDir, env }) {
  const dir = runDir ? path.resolve(runDir) : path.join(runsRoot(env), `${lib.nowStamp()}-${name}-${lib.randHex(3)}`);
  // An existing --run-dir keeps the caller's own permissions; the files are private either way.
  if (!fs.existsSync(dir)) lib.mkdir0700(dir);
  const run = { dir, rawLog: path.join(dir, 'raw.log'), textFile: path.join(dir, 'text.md'), isDefault: !runDir };
  fs.rmSync(run.rawLog, { force: true });
  // Kept open, and the folder remembered: an agent that can write here could put links in their place, and this
  // process writes outside the sandbox.
  run.rawFd = fs.openSync(run.rawLog, 'ax', 0o600);
  run.id = folderId(dir);
  return run;
}

function saveStart(run, { argv, brief }) {
  writePrivate(path.join(run.dir, 'argv.json'), JSON.stringify(argv, null, 2) + '\n');
  writePrivate(path.join(run.dir, 'stdin.txt'), brief || '');
}

function saveEnd(run, { envelope, text }) {
  if (!isIntact(run)) throw new Error('its folder was removed or replaced during the run');
  writePrivate(run.textFile, text || '');
  writePrivate(path.join(run.dir, 'envelope.json'), JSON.stringify(envelope, null, 2) + '\n');
}

function keepCount(env) {
  const raw = env.DELEGATE_KEEP_RUNS;
  return raw != null && /^\d+$/.test(raw.trim()) ? Number(raw) : DEFAULT_KEEP;
}

function prune(run, env) {
  if (!run.isDefault) return;
  const root = runsRoot(env);
  try {
    if (!fs.lstatSync(root).isDirectory()) return;
    const names = fs
      .readdirSync(root, { withFileTypes: true })
      .filter((d) => d.isDirectory() && NAME_RE.test(d.name))
      .map((d) => d.name)
      .sort();
    for (const name of names.slice(0, Math.max(0, names.length - Math.max(1, keepCount(env))))) {
      const dir = path.join(root, name);
      if (dir === run.dir) continue;
      // Without an envelope the run may still be going.
      const finished = fs.existsSync(path.join(dir, 'envelope.json'));
      if (!finished && Date.now() - fs.lstatSync(dir).mtimeMs < UNFINISHED_MS) continue;
      fs.rmSync(dir, { recursive: true, force: true });
    }
  } catch {
    /* pruning is housekeeping; it never fails a run */
  }
}

module.exports = { createRun, runDirProblem, isIntact, saveStart, saveEnd, prune, NAME_RE };
