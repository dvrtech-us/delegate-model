'use strict';

/**
 * Sandbox selection and command wrapping.
 *
 * resolveSandbox() decides which kind applies and fails closed. wrapCommand()
 * turns a plan into the argv to spawn. All paths derive from the env passed to
 * resolveSandbox (carried in the plan), never from os.homedir().
 */

const { spawnSync } = require('child_process');
const fs = require('fs');
const path = require('path');
const { findBinary } = require('../lib');

const REQUESTS = ['auto', 'native', 'bwrap', 'external', 'off'];
const PROBE_TIMEOUT_MS = 5000;
const SYSTEM_BIN_DIRS = ['/usr/bin', '/bin'];

/** Credential and other-agent locations, relative to HOME. */
const HOME_SECRETS = [
  '.ssh', '.gnupg', '.aws', '.azure', '.kube', '.docker',
  '.git-credentials', '.netrc', '.npmrc', '.pypirc',
  '.config/git', '.config/gh', '.config/glab-cli', '.config/gcloud',
  '.cargo/credentials', '.cargo/credentials.toml', '.terraform.d', '.password-store',
  '.local/share/keyrings', '.mozilla', '.config/google-chrome', '.config/chromium',
  '.grok', '.codex', '.claude', '.claude.json', '.gemini', '.qwen', '.kimi',
  '.config/claude', '.config/opencode', '.local/share/opencode', '.local/state/opencode', '.opencode',
  '.cursor', '.config/cursor', '.config/goose', '.local/share/goose', '.local/state/goose', '.config/amp', '.copilot', '.config/github-copilot',
  '.continue', '.pi', '.factory', '.augment',
];

/** Environment variables that relocate one of the above (or a runtime socket folder). */
const ENV_SECRETS = [
  'CODEX_HOME', 'CLAUDE_CONFIG_DIR', 'GROK_HOME', 'GNUPGHOME', 'DOCKER_CONFIG', 'KUBECONFIG',
  'AWS_SHARED_CREDENTIALS_FILE', 'AWS_CONFIG_FILE', 'GOOGLE_APPLICATION_CREDENTIALS',
  'CLOUDSDK_CONFIG', 'AZURE_CONFIG_DIR', 'NPM_CONFIG_USERCONFIG', 'XDG_RUNTIME_DIR',
];

/** Daemon sockets outside /run that would let the agent act outside the sandbox. */
const OUTSIDE_SOCKETS = ['/var/lib/lxd/unix.socket', '/var/snap/lxd/common/lxd/unix.socket'];

/** Mounted empty; anything needed below them is bound back explicitly. */
const FRESH_DIRS = ['/tmp', '/var/tmp', '/run'];

// When two operations name the same path, the higher rank wins.
const RANK = { tmpfs: 0, rw: 1, ro: 2, hide: 3 };

function fail(cls, message, hint) {
  return { ok: false, error: { class: cls, message, hint } };
}

function isInside(child, parent) {
  if (child === parent) return true;
  return child.startsWith(parent.endsWith(path.sep) ? parent : parent + path.sep);
}

function realOrNull(p) {
  try {
    return fs.realpathSync(p);
  } catch {
    return null;
  }
}

function lstatOrNull(p) {
  try {
    return fs.lstatSync(p);
  } catch {
    return null;
  }
}

function secretCandidates(env) {
  const home = env.HOME;
  const out = HOME_SECRETS.map((rel) => path.join(home, rel));
  const xdg = [
    [env.XDG_CONFIG_HOME, ['git', 'gh', 'glab-cli', 'gcloud', 'opencode', 'goose', 'claude', 'github-copilot']],
    [env.XDG_DATA_HOME, ['opencode', 'keyrings', 'goose']],
    [env.XDG_STATE_HOME, ['opencode']],
  ];
  for (const [base, names] of xdg) {
    if (base && path.isAbsolute(base)) out.push(...names.map((n) => path.join(base, n)));
  }
  for (const name of ENV_SECRETS) {
    for (const p of String(env[name] || '').split(path.delimiter)) {
      // A variable pointing at HOME or above must not hide the whole tree.
      if (path.isAbsolute(p) && !isInside(home, path.resolve(p))) out.push(path.resolve(p));
    }
  }
  return out;
}

function probeBwrap({ bwrap, setpriv, env }) {
  const truth = findBinary('true', { env, extraDirs: SYSTEM_BIN_DIRS }) || '/bin/true';
  const args = [
    '--die-with-parent', '--unshare-pid', '--unshare-ipc', '--new-session',
    '--ro-bind', '/', '/', '--dev', '/dev', '--proc', '/proc',
    '--tmpfs', '/tmp', '--tmpfs', '/run', '--remount-ro', '/run', '--', truth,
  ];
  const file = setpriv || bwrap;
  const argv = setpriv ? ['--no-new-privs', bwrap, ...args] : args;
  const r = spawnSync(file, argv, { env, encoding: 'utf8', timeout: PROBE_TIMEOUT_MS });
  if (r.status === 0) return { ok: true, detail: '' };
  const detail = (r.error && r.error.message) || String(r.stderr || '').trim() || `exit ${r.status}`;
  return { ok: false, detail };
}

function resolveSandbox(opts) {
  const { preset, mode, cwd } = opts;
  const requested = opts.requested || 'auto';
  const platform = opts.platform || process.platform;
  const env = opts.env || process.env;
  const findBin = opts.findBin || findBinary;
  const probe = opts.probe || probeBwrap;

  if (!REQUESTS.includes(requested)) {
    return fail('usage', `unknown sandbox "${requested}"`, `use one of: ${REQUESTS.join(', ')}`);
  }
  if (mode !== 'read' && mode !== 'write') {
    return fail('usage', `unknown mode "${mode}"`, 'use --mode read or --mode write');
  }

  const linux = platform === 'linux';
  const native = (preset && preset.native) || null;
  const find = (name) => findBin(name, { env, platform, extraDirs: SYSTEM_BIN_DIRS });
  const setpriv = linux ? find('setpriv') : null;
  const warnings = [];

  let kind = requested;
  if (kind === 'auto') kind = native ? 'native' : 'bwrap';

  let bwrap = null;
  if (kind === 'native' && !native) {
    return fail(
      'sandbox_unavailable',
      `${(preset && preset.name) || 'this agent'} has no native sandbox`,
      'use --sandbox bwrap (Linux), or --sandbox external if the caller already isolates the process'
    );
  }
  if (kind === 'bwrap') {
    const hint =
      'install bubblewrap and allow unprivileged user namespaces, or use --sandbox external if already isolated';
    if (!linux) return fail('sandbox_unavailable', `bwrap is only available on Linux, not ${platform}`, hint);
    if (!env.HOME || !path.isAbsolute(env.HOME)) {
      return fail('sandbox_unavailable', 'HOME is not set, so credential folders cannot be hidden', 'set HOME');
    }
    if (mode === 'write' && cwd && (realOrNull(cwd) || path.resolve(cwd)) === path.parse(path.resolve(cwd)).root) {
      return fail('usage', 'write mode cannot use the filesystem root as --cwd', 'pass a project folder');
    }
    bwrap = find('bwrap');
    if (!bwrap) return fail('sandbox_unavailable', 'bwrap was not found on PATH', hint);
    const r = probe({ bwrap, setpriv, env });
    if (!r.ok) return fail('sandbox_unavailable', `bwrap probe failed: ${r.detail}`, hint);
  }

  let noNewPrivs = false;
  if (linux && kind !== 'off') {
    // bwrap always sets no_new_privs itself; other kinds depend on setpriv.
    noNewPrivs = kind === 'bwrap' || Boolean(setpriv);
    if (!noNewPrivs) warnings.push('setpriv not found: the agent starts without no_new_privs');
  }
  if (kind === 'off') warnings.push('sandbox is off: the agent can read and write anything this user can');

  let profile = null;
  if (kind === 'native') profile = native[mode];
  else if (kind === 'bwrap') profile = mode === 'write' ? 'workspace' : 'read-only';

  const plan = { ok: true, kind, profile, noNewPrivs, warnings, setpriv: noNewPrivs ? setpriv : null };
  if (kind === 'bwrap') {
    plan.bwrap = bwrap;
    plan.home = env.HOME;
    plan.secrets = secretCandidates(env);
    plan.tmpdir = env.TMPDIR || null;
  }
  return plan;
}

/** Every symlink crossed while resolving `file`, and the final real path. */
function traceLinks(file) {
  const links = [];
  let cur = path.parse(file).root;
  let rest = file.slice(cur.length).split(path.sep).filter(Boolean);
  while (rest.length) {
    const next = path.join(cur, rest.shift());
    const st = lstatOrNull(next);
    if (!st) return { links, real: null };
    if (!st.isSymbolicLink()) {
      cur = next;
      continue;
    }
    if (links.length > 40) return { links, real: null };
    const target = fs.readlinkSync(next);
    links.push({ link: next, target });
    const abs = path.resolve(cur, target);
    cur = path.parse(abs).root;
    rest = abs.slice(cur.length).split(path.sep).filter(Boolean).concat(rest);
  }
  return { links, real: cur };
}

/** The deepest mount operation at or above `p`, or null (plain read-only root). */
function covering(ops, p) {
  let best = null;
  for (const target of ops.keys()) {
    if (isInside(p, target) && (!best || target.length > best.length)) best = target;
  }
  return best ? { path: best, type: ops.get(best) } : null;
}

function addOp(ops, p, type) {
  const prev = ops.get(p);
  if (prev === undefined || RANK[type] > RANK[prev]) ops.set(p, type);
}

/**
 * Turn intermediate folders between a writable mount and `target` into mount
 * points, so that none of them can be renamed out from under the protection.
 */
function pinParents(ops, target) {
  const top = covering(ops, path.dirname(target));
  if (!top || top.type !== 'rw') return;
  for (let dir = path.dirname(target); dir !== top.path; dir = path.dirname(dir)) addOp(ops, dir, 'rw');
}

/** Create a placeholder if nothing is there, so it can be mounted read-only. */
function ensureFile(file) {
  if (!lstatOrNull(file)) fs.writeFileSync(file, '', { flag: 'wx' });
}

function ensureDir(dir) {
  if (!lstatOrNull(dir)) fs.mkdirSync(dir);
}

/**
 * Write-mode protection for one git dir. A path that does not exist cannot be
 * mounted over, so harmless placeholders are created on the host and kept:
 * empty hooks/, info/attributes and config.worktree. A missing `commondir` gets
 * no placeholder, since other git programs may misread one: tripwire.js checks it.
 */
function guardGitDir(ops, dir, prepare) {
  const at = (rel) => path.join(dir, rel);
  const linked = fs.existsSync(at('commondir')) && !fs.existsSync(at('objects'));
  const readOnly = [];
  const protect = (rel, create) => {
    if (prepare && create) create(at(rel));
    else if (!create && !lstatOrNull(at(rel))) return;
    readOnly.push(rel);
  };

  addOp(ops, dir, 'rw');
  pinParents(ops, dir);
  protect('config', ensureFile);
  protect('config.worktree', ensureFile);
  if (linked) {
    protect('commondir');
    protect('gitdir');
    protect('hooks');
  } else {
    protect('hooks', ensureDir);
    if (prepare) ensureDir(at('info'));
    addOp(ops, at('info'), 'rw');
    protect('info/attributes', ensureFile);
    protect('commondir');
    // Submodule and linked-worktree git dirs carry their own config and hooks.
    protect('modules');
    protect('worktrees');
  }
  for (const rel of readOnly) addOp(ops, realOrNull(at(rel)) || at(rel), 'ro');
}

function bwrapArgs({ plan, bin, cwd, mode, statePaths, protectedPaths, readPaths, hiddenPaths, gitDirs, prepare }) {
  const ops = new Map();
  const workdir = realOrNull(cwd) || path.resolve(cwd);

  for (const dir of FRESH_DIRS) {
    const real = realOrNull(dir);
    if (real) addOp(ops, real, 'tmpfs');
  }
  // Name resolution, and NixOS system binaries, live under /run.
  for (const p of ['/etc/resolv.conf', '/run/systemd/resolve', '/run/resolvconf', '/run/current-system']) {
    const real = realOrNull(p);
    if (real && isInside(real, '/run')) addOp(ops, real, 'ro');
  }

  addOp(ops, workdir, mode === 'write' ? 'rw' : 'ro');

  const states = [];
  for (const p of statePaths || []) {
    const real = realOrNull(p);
    if (!real) continue;
    states.push(path.resolve(p), real);
    addOp(ops, real, 'rw');
  }
  // The agent's own configuration: visible, but not writable.
  for (const p of readPaths || []) {
    const real = realOrNull(p);
    if (!real) continue;
    states.push(path.resolve(p), real);
    pinParents(ops, real);
    addOp(ops, real, 'ro');
  }
  // Settings, hooks and rules the agent would load outside the sandbox next time.
  for (const p of protectedPaths || []) {
    const real = realOrNull(p);
    if (!real || (covering(ops, real) || {}).type !== 'rw') continue;
    pinParents(ops, real);
    addOp(ops, real, 'ro');
  }

  for (const p of (plan.secrets || []).concat(OUTSIDE_SOCKETS)) {
    const real = realOrNull(p);
    if (!real || isInside(real, '/dev') || isInside(plan.home, real)) continue;
    if (states.some((s) => isInside(real, s) || isInside(p, s))) continue;
    // Already invisible inside an empty /run or /tmp.
    const top = covering(ops, real);
    if (top && top.type === 'tmpfs') continue;
    addOp(ops, real, 'hide');
  }
  // Inside the agent's own folders, so the rule above leaves them visible.
  for (const p of hiddenPaths || []) {
    const real = realOrNull(p);
    if (real) addOp(ops, real, 'hide');
  }

  const dirs = (gitDirs || []).map(realOrNull).filter(Boolean);
  // Parents first: the common dir's read-only worktrees/ precedes the linked dir.
  dirs.sort((a, b) => a.length - b.length);
  for (const dir of dirs) {
    if (mode === 'write') guardGitDir(ops, dir, prepare);
    else addOp(ops, dir, 'ro');
  }
  // In a linked worktree (or submodule) .git is a file naming the git dir.
  const dotGit = path.join(workdir, '.git');
  const dotGitStat = lstatOrNull(dotGit);
  if (mode === 'write' && dotGitStat && dotGitStat.isFile()) addOp(ops, dotGit, 'ro');

  // Keep the agent's own executable reachable if a mount above would hide it.
  const links = [];
  if (bin && path.isAbsolute(bin)) {
    const trace = traceLinks(bin);
    const hidden = (p) => {
      const top = covering(ops, p);
      return top && (top.type === 'hide' || top.type === 'tmpfs') ? top : null;
    };
    const top = trace.real && hidden(trace.real);
    if (top) {
      // Bind the top-level entry below the hidden folder, so siblings (node_modules) come along.
      const first = path.relative(top.path, trace.real).split(path.sep)[0];
      addOp(ops, first ? path.join(top.path, first) : trace.real, 'ro');
    }
    for (const l of trace.links) if (hidden(l.link)) links.push(l);
  }

  const args = [
    '--die-with-parent', '--unshare-pid', '--unshare-ipc', '--new-session',
    '--ro-bind', '/', '/', '--dev', '/dev', '--proc', '/proc',
  ];
  const depth = (p) => p.split(path.sep).filter(Boolean).length;
  const ordered = [...ops.keys()].sort((a, b) => depth(a) - depth(b));
  const remount = [];
  for (const p of ordered) {
    const type = ops.get(p);
    if (type === 'rw') args.push('--bind', p, p);
    else if (type === 'ro') args.push('--ro-bind', p, p);
    else if (type === 'tmpfs') {
      args.push('--tmpfs', p);
      if (p === '/run') remount.push(p);
    } else if (fs.statSync(p).isDirectory()) {
      args.push('--tmpfs', p);
      remount.push(p);
    } else {
      args.push('--ro-bind', '/dev/null', p);
    }
  }
  for (const l of links) args.push('--symlink', l.target, l.link);
  // A TMPDIR below the private /tmp has to exist there.
  const tmp = plan.tmpdir && path.resolve(plan.tmpdir);
  if (tmp && covering(ops, tmp)?.type === 'tmpfs') args.push('--dir', tmp);
  // Last, so that mount points could still be created inside these.
  for (const p of remount) args.push('--remount-ro', p);
  args.push('--chdir', workdir);
  return args;
}

/**
 * Build the command to spawn. In bwrap write mode this creates the git
 * placeholders described at guardGitDir(); pass dryRun to leave the disk alone.
 */
function wrapCommand({ plan, bin, args, cwd, mode, statePaths, protectedPaths, readPaths, hiddenPaths, gitDirs, dryRun }) {
  let file = bin;
  let argv = (args || []).slice();
  if (plan.kind === 'bwrap') {
    const mounts = bwrapArgs({ plan, bin, cwd, mode, statePaths, protectedPaths, readPaths, hiddenPaths, gitDirs, prepare: !dryRun });
    argv = mounts.concat(['--', bin], argv);
    file = plan.bwrap || 'bwrap';
  }
  if (plan.kind !== 'off' && plan.noNewPrivs && plan.setpriv !== null) {
    argv = ['--no-new-privs', file, ...argv];
    file = plan.setpriv || 'setpriv';
  }
  return { file, argv };
}

module.exports = { resolveSandbox, wrapCommand, probeBwrap };
