'use strict';

/**
 * Observes what a run did to a git work tree. Zero npm dependencies.
 *
 * The repository is untrusted: hooks, fsmonitor, clean/process filters, gpg and
 * lazy fetch are all turned off, submodule work trees are read by separate calls
 * with the same protections, and the index is never written.
 *
 * All paths are relative to the REPOSITORY ROOT (top of the work tree), even when
 * cwd is a subdirectory, and the whole work tree is observed.
 *
 * All refs are compared, so a background fetch or another process working in the
 * same repository also shows up as a ref change. Ignored files are not observed, but a change of the ignore rules in
 * .git/info counts as a config change. snapshot.partial says why some evidence is weaker or missing.
 */

const { spawnSync } = require('child_process');
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');

const MAX_HASH_BYTES = 64 * 1024 * 1024;
const MAX_TOTAL_BYTES = 512 * 1024 * 1024;
const MAX_HASH_FILES = 20000;
const MAX_COMMITS = 50;
const MAX_NESTED = 4;
const MAX_NESTED_REPOS = 100;
const GIT_TIMEOUT_MS = 60000;

const SAFE_CONFIG = [
  'core.fsmonitor=false',
  'core.hooksPath=/dev/null',
  'core.untrackedCache=false',
  'log.showSignature=false',
  'protocol.allow=never',
];

function gitEnv(overrides) {
  const env = Object.assign({}, process.env);
  for (const k of ['GIT_DIR', 'GIT_WORK_TREE', 'GIT_INDEX_FILE', 'GIT_COMMON_DIR', 'GIT_OBJECT_DIRECTORY', 'GIT_NAMESPACE', 'GIT_EXTERNAL_DIFF']) {
    delete env[k];
  }
  Object.assign(env, { GIT_OPTIONAL_LOCKS: '0', GIT_TERMINAL_PROMPT: '0', GIT_NO_LAZY_FETCH: '1', GIT_NO_REPLACE_OBJECTS: '1' });
  let n = Number(env.GIT_CONFIG_COUNT) || 0;
  for (const [key, value] of overrides) {
    env[`GIT_CONFIG_KEY_${n}`] = key;
    env[`GIT_CONFIG_VALUE_${n}`] = value;
    n++;
  }
  if (n) env.GIT_CONFIG_COUNT = String(n);
  return env;
}

/** Output is latin1 so that any file name survives byte for byte. Returns null on failure. */
function run(cwd, args, { overrides = [], input, okStatus = [0] } = {}) {
  const config = SAFE_CONFIG.flatMap((c) => ['-c', c]);
  const r = spawnSync('git', ['-C', cwd, ...config, ...args], {
    encoding: 'latin1',
    env: gitEnv(overrides),
    input,
    timeout: GIT_TIMEOUT_MS,
    maxBuffer: 256 * 1024 * 1024,
  });
  if (r.error || !okStatus.includes(r.status)) return null;
  return r.stdout;
}

const utf8 = (s) => Buffer.from(s, 'latin1').toString('utf8');
const sha = (s) => crypto.createHash('sha256').update(s).digest('hex');
const nul = (s) => (s ? s.split('\0').filter(Boolean) : []);

/** "filter.NAME.clean|smudge|process" -> effective value (latin1), or null when the config cannot be read. */
function filterPrograms(cwd, overrides) {
  const out = run(cwd, ['config', '--null', '--get-regexp', '^filter\\.'], { overrides, okStatus: [0, 1] });
  if (out == null) return null;
  const programs = new Map();
  for (const item of nul(out)) {
    const [key] = item.split('\n', 1);
    if (/^filter\.[\s\S]*\.(clean|smudge|process)$/.test(key)) programs.set(key, item.slice(key.length + 1));
  }
  return programs;
}

/**
 * Blank every configured filter driver so status cannot run one. Returns {drivers, overrides}, or null when that did
 * not work: git before 2.31 ignores GIT_CONFIG_COUNT, and a name that is not UTF-8 cannot be passed on. "-c" is no
 * alternative because it cannot carry a name with "=".
 */
function filterOverrides(cwd) {
  const programs = filterPrograms(cwd, []);
  if (programs == null) return null;
  const drivers = new Set([...programs.keys()].map((k) => k.slice('filter.'.length, k.lastIndexOf('.'))));
  const overrides = [...drivers].flatMap((d) => [
    [`filter.${utf8(d)}.clean`, ''],
    [`filter.${utf8(d)}.smudge`, ''],
    [`filter.${utf8(d)}.process`, ''],
    [`filter.${utf8(d)}.required`, 'false'],
  ]);
  if (drivers.size) {
    const left = filterPrograms(cwd, overrides);
    if (left == null || [...left.values()].some((v) => v !== '')) return null;
  }
  return { drivers, overrides };
}

function hashFile(file, size) {
  const hash = crypto.createHash('sha256');
  const buf = Buffer.alloc(Math.min(1024 * 1024, size + 1));
  const fd = fs.openSync(file, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0) | (fs.constants.O_NONBLOCK || 0));
  try {
    let n;
    while ((n = fs.readSync(fd, buf, 0, buf.length, null)) > 0) hash.update(buf.subarray(0, n));
  } finally {
    fs.closeSync(fd);
  }
  return hash.digest('hex');
}

const newBudget = () => ({ bytes: 0, files: 0, approximate: [] });

/**
 * Identity of a work tree path, without following links or using git filters: {hash, stat}. hash is null for a file
 * past the budget, which is then compared by mode, size and mtime only.
 */
function fingerprint(full, budget) {
  const only = (text) => ({ hash: text, stat: text });
  try {
    const st = fs.lstatSync(full);
    if (st.isSymbolicLink()) return only(`link:${fs.readlinkSync(full, 'latin1')}`);
    if (st.isDirectory()) return only('dir');
    if (!st.isFile()) return only(`special:${st.mode}`);
    const mode = st.mode & 0o111 ? 'x' : '-';
    const stat = `stat:${mode}:${st.size}:${st.mtimeMs}`;
    if (st.size > MAX_HASH_BYTES || budget.bytes + st.size > MAX_TOTAL_BYTES || budget.files >= MAX_HASH_FILES) {
      budget.approximate.push(full.toString('utf8'));
      return { hash: null, stat };
    }
    budget.bytes += st.size;
    budget.files++;
    return { hash: `sha256:${mode}:${hashFile(full, st.size)}`, stat };
  } catch (e) {
    return only(e.code === 'ENOENT' || e.code === 'ENOTDIR' ? 'missing' : `unreadable:${e.code}`);
  }
}

const sameContent = (b, a) => (b.hash && a.hash ? b.hash === a.hash : b.stat === a.stat);

function resolveGitDirs(cwd, lines) {
  const dirs = [];
  for (const d of lines) {
    try {
      dirs.push(fs.realpathSync(path.resolve(cwd, utf8(d))));
    } catch {
      /* vanished */
    }
  }
  return [...new Set(dirs)];
}

/** Real paths of [git dir, common git dir], deduplicated; [] when not a repository. */
function gitDirs(cwd) {
  const out = run(cwd, ['rev-parse', '--git-dir', '--git-common-dir']);
  return out == null ? [] : resolveGitDirs(cwd, out.split('\n').filter(Boolean));
}

const identity = (full) => {
  const f = fingerprint(full, newBudget());
  return f.hash || f.stat;
};

function hashTree(dir, out, depth) {
  let entries;
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch {
    return;
  }
  for (const e of entries.sort((a, b) => (a.name < b.name ? -1 : 1))) {
    const full = path.join(dir, e.name);
    if (e.isDirectory() && depth < 4) hashTree(full, out, depth + 1);
    else out.push(`${full}=${identity(full)}`);
  }
}

/** Fingerprint of config, hooks and the ignore, attribute and sparse rules in both git dirs. */
function configFingerprint(dirs) {
  const out = [];
  for (const dir of dirs) {
    for (const name of ['config', 'config.worktree', 'hooks', 'info/exclude', 'info/attributes', 'info/sparse-checkout']) {
      const full = path.join(dir, name);
      out.push(`${full}=${identity(full)}`);
      // "hooks" may be a link to a folder; its contents are what would run.
      if (name === 'hooks') hashTree(full, out, 0);
    }
  }
  return sha(out.join('\n'));
}

function parseStatus(out) {
  const entries = [];
  const branch = {};
  const fields = out.split('\0');
  for (let i = 0; i < fields.length; i++) {
    const f = fields[i];
    if (!f) continue;
    const skip = (n) => {
      let at = 0;
      for (let k = 0; k < n; k++) at = f.indexOf(' ', at) + 1;
      return f.slice(at);
    };
    if (f[0] === '#') {
      const [, key, value] = /^# branch\.(\S+) ([\s\S]*)$/.exec(f) || [];
      if (key) branch[key] = value;
    } else if (f[0] === '?') entries.push({ path: f.slice(2), xy: '??', index: '' });
    else if (f[0] === '1') {
      const meta = f.split(' ', 8);
      entries.push({ path: skip(8), xy: meta[1], index: `${meta[4]}:${meta[7]}` });
    } else if (f[0] === '2') {
      const meta = f.split(' ', 9);
      entries.push({ path: skip(9), xy: meta[1], index: `${meta[4]}:${meta[7]}`, from: fields[++i] });
    } else if (f[0] === 'u') {
      const meta = f.split(' ', 10);
      entries.push({ path: skip(10), xy: meta[1], index: meta.slice(7, 10).join(':') });
    }
  }
  return { entries, branch };
}

/** Tracked paths whose attributes select one of the configured filter drivers. */
function filteredPaths(root, drivers, tracked) {
  if (!drivers.size || !tracked.size) return [];
  const input = Buffer.from([...tracked.keys()].map((p) => `${p}\0`).join(''), 'latin1');
  const fields = (run(root, ['check-attr', '-z', '--stdin', 'filter'], { input }) || '').split('\0');
  const out = [];
  for (let i = 0; i + 2 < fields.length; i += 3) if (drivers.has(fields[i + 2])) out.push(fields[i]);
  return out;
}

/** shared: state for the whole snapshot, nested repositories included. */
function take(cwd, depth, shared) {
  // One call, because a tree can hold many nested repositories. Only the top level can span several lines.
  const where = (run(cwd, ['rev-parse', '--is-inside-work-tree', '--show-toplevel', '--git-dir', '--git-common-dir']) || '').replace(/\n$/, '').split('\n');
  if (where[0] !== 'true' || where.length < 4) return null;
  const root = utf8(where.slice(1, -2).join('\n'));
  const filters = filterOverrides(root);
  if (filters == null) return null;
  const status = run(
    root,
    ['status', '--porcelain=v2', '--branch', '--no-ahead-behind', '-z', '--untracked-files=all', '--renames', '--ignore-submodules=dirty'],
    { overrides: filters.overrides }
  );
  const staged = run(root, ['ls-files', '-v', '--stage', '-z']);
  // Object types are not asked for: that fails for the whole list when one ref points at a missing object.
  const refList = run(root, ['for-each-ref', '--format=%(refname)%00%(objectname)%00']);
  if (status == null || staged == null || refList == null) return null;

  const { entries, branch } = parseStatus(status);
  const { budget } = shared;
  const snap = {
    root,
    head: /^[0-9a-f]+$/.test(branch.oid) ? branch.oid : null,
    headRef: branch.head,
    refs: {},
    tips: [],
    entries: new Map(),
    filtered: new Map(),
    nested: new Map(),
    nestedSkipped: new Set(),
    ignored: new Set(shared.ignore.map((p) => Buffer.from(path.relative(root, p)).toString('latin1'))),
    index: sha(staged),
    config: configFingerprint(resolveGitDirs(cwd, where.slice(-2))),
    approximate: budget.approximate,
    partial: null,
  };

  const refFields = refList.split('\0');
  for (let i = 0; i + 1 < refFields.length; i += 2) {
    snap.refs[utf8(refFields[i].replace(/^\n/, ''))] = refFields[i + 1];
    snap.tips.push(refFields[i + 1]);
  }
  if (snap.head) snap.tips.push(snap.head);

  const look = (rel, from) => fingerprint(Buffer.concat([Buffer.from(`${root}/`), Buffer.from(rel, 'latin1')]), from || budget);
  const nestedRepo = (rel) => {
    const clean = rel.replace(/\/$/, '');
    const dir = path.join(root, utf8(clean));
    try {
      if (!fs.lstatSync(dir).isDirectory() || !fs.existsSync(path.join(dir, '.git'))) return;
    } catch {
      return;
    }
    if (depth >= MAX_NESTED || shared.nested >= MAX_NESTED_REPOS) {
      snap.nestedSkipped.add(clean);
      shared.reasons.add(`only ${MAX_NESTED_REPOS} nested repositories, ${MAX_NESTED} levels deep, are examined`);
      return;
    }
    shared.nested++;
    const sub = take(dir, depth + 1, shared);
    if (!sub) shared.reasons.add('a nested repository could not be read');
    // Guard against a broken .git that makes git answer for the parent.
    else if (sub.root !== root) snap.nested.set(clean, sub);
  };

  for (const e of entries) {
    if (snap.ignored.has(e.path)) continue;
    snap.entries.set(e.path, Object.assign({ xy: e.xy, index: e.index }, look(e.path)));
    if (e.from && e.xy.includes('R') && !snap.entries.has(e.from)) {
      snap.entries.set(e.from, Object.assign({ xy: 'D.', index: '', renameSource: true }, look(e.from)));
    }
    if (e.xy === '??' && e.path.endsWith('/')) nestedRepo(e.path);
  }
  const tracked = new Map();
  for (const f of nul(staged)) {
    const tab = f.indexOf('\t');
    const rel = f.slice(tab + 1);
    const [flag, mode, oid] = f.slice(0, tab).split(' ');
    tracked.set(rel, `${mode}:${oid}`);
    // Paths git status is told not to look at (assume-unchanged, skip-worktree).
    if (/[a-zS]/.test(flag) && !snap.entries.has(rel)) snap.entries.set(rel, Object.assign({ xy: '..', index: flag, watched: true }, look(rel)));
    if (mode === '160000') nestedRepo(rel);
  }
  // With its filter blanked, a file that was only touched looks modified. Keep its content so compare() can tell.
  const spare = newBudget();
  for (const rel of filteredPaths(root, filters.drivers, tracked)) {
    if (!snap.entries.has(rel)) snap.filtered.set(rel, Object.assign({ index: tracked.get(rel) }, look(rel, spare)));
  }
  return snap;
}

function realFile(file) {
  try {
    return fs.realpathSync(file);
  } catch {
    try {
      return path.join(fs.realpathSync(path.dirname(file)), path.basename(file)); // not there yet
    } catch {
      return path.resolve(file);
    }
  }
}

/** null when cwd is not inside a git work tree, git is unavailable, or filters cannot be blanked. ignore: absolute files. */
function snapshot(cwd, { ignore = [] } = {}) {
  const shared = { budget: newBudget(), nested: 0, reasons: new Set(), ignore: ignore.filter(Boolean).map(realFile) };
  try {
    const snap = take(cwd, 0, shared);
    if (!snap) return null;
    if (snap.approximate.length) shared.reasons.add('files over the hashing limit are compared by size and time only');
    snap.partial = [...shared.reasons].join('; ') || null;
    return snap;
  } catch {
    return null;
  }
}

/** The text of "git status --short", without running filters. '' when there is nothing to show or it cannot be read. */
function statusText(cwd) {
  const filters = filterOverrides(cwd);
  if (filters == null) return '';
  const out = run(cwd, ['-c', 'color.status=false', 'status', '--short', '--ignore-submodules=dirty'], { overrides: filters.overrides });
  return out == null ? '' : utf8(out);
}

const LETTERS = { A: 'added', D: 'deleted', R: 'renamed', C: 'added' };

/** path -> status for everything that differs between two commits. */
function committedFiles(root, from, to) {
  const out = new Map();
  if (from === to || !to) return out;
  if (!from) {
    for (const p of nul(run(root, ['ls-tree', '-r', '-z', '--name-only', '--full-tree', to]))) out.set(p, 'added');
    return out;
  }
  const fields = nul(run(root, ['diff-tree', '-r', '-z', '--name-status', '--no-renames', '--no-ext-diff', '--no-textconv', from, to]));
  for (let i = 0; i + 1 < fields.length; i += 2) out.set(fields[i + 1], LETTERS[fields[i][0]] || 'modified');
  return out;
}

function newCommits(before, after) {
  const old = new Set(before.tips);
  const tips = [...new Set(after.tips)].filter((t) => !old.has(t));
  if (!tips.length) return [];
  const input = tips.concat([...old].map((t) => `^${t}`)).join('\n') + '\n';
  const out = run(after.root, ['log', `--max-count=${MAX_COMMITS}`, '--ignore-missing', '--no-show-signature', '--encoding=UTF-8', '--format=%H%x00%s%x00', '--stdin'], { input });
  const fields = out ? out.split('\0') : [];
  const commits = [];
  for (let i = 0; i + 1 < fields.length; i += 2) commits.push({ id: fields[i].trim(), subject: utf8(fields[i + 1]) });
  return commits;
}

function statusOf(b, a) {
  if (a.hash === 'missing') return 'deleted';
  if (b) return sameContent(b, a) ? 'staged' : 'modified';
  if (a.xy === '??') return 'added';
  if (a.xy.includes('R')) return 'renamed';
  if (a.xy.includes('A')) return 'added';
  return 'modified';
}

/** A filtered file that status lists in one snapshot only, with the same content and index entry in both. */
const sameFiltered = (b, a) => !!b && !!a && b.index === a.index && sameContent(b, a);

function diffSnapshots(before, after) {
  const committed = committedFiles(after.root, before.head, after.head);
  const files = new Map();
  const paths = new Set([...before.entries.keys(), ...after.entries.keys(), ...committed.keys()]);
  for (const p of paths) {
    if (before.ignored.has(p) || after.ignored.has(p)) continue;
    const b = before.entries.get(p);
    const a = after.entries.get(p);
    let status = null;
    if (b && a) {
      if (!sameContent(b, a) || b.index !== a.index) status = statusOf(b, a);
      else if (committed.has(p)) status = committed.get(p);
    } else if (!committed.has(p) && sameFiltered(b || before.filtered.get(p), a || after.filtered.get(p))) {
      continue;
    } else if (a) {
      // A newly watched flag on an otherwise clean file is an index change.
      status = a.watched ? 'staged' : committed.get(p) || statusOf(null, a);
    } else if (b) {
      if (committed.has(p)) status = committed.get(p);
      else {
        const now = fingerprint(Buffer.concat([Buffer.from(`${after.root}/`), Buffer.from(p, 'latin1')]), newBudget());
        if (now.hash === 'missing') status = b.hash === 'missing' ? 'staged' : 'deleted';
        else status = b.watched && sameContent(b, now) ? 'staged' : 'reverted';
      }
    } else status = committed.get(p);
    if (status) files.set(utf8(p), status);
  }

  let commits = newCommits(before, after);
  const refNames = new Set([...Object.keys(before.refs), ...Object.keys(after.refs)]);
  let refsChanged = before.head !== after.head || before.headRef !== after.headRef || [...refNames].some((r) => before.refs[r] !== after.refs[r]);
  let configChanged = before.config !== after.config;
  const preexisting = [];
  for (const [p, e] of before.entries) {
    if (!e.watched && !e.renameSource && !files.has(utf8(p))) preexisting.push(utf8(p));
  }

  for (const rel of new Set([...before.nested.keys(), ...after.nested.keys()])) {
    const b = before.nested.get(rel);
    const a = after.nested.get(rel);
    const name = utf8(rel);
    if (!b || !a) {
      if (before.nestedSkipped.has(rel) || after.nestedSkipped.has(rel)) continue;
      // Appeared or vanished: report the folder itself.
      if (!files.has(name) && !files.has(`${name}/`)) files.set(name, a ? 'added' : 'deleted');
      continue;
    }
    const inner = diffSnapshots(b, a);
    for (const f of inner.files) files.set(`${name}/${f.path}`, f.status);
    commits = commits.concat(inner.commits);
    refsChanged = refsChanged || inner.refsChanged;
    configChanged = configChanged || inner.configChanged;
    for (const p of inner.preexisting) preexisting.push(`${name}/${p}`);
    if (inner.changed) {
      const at = preexisting.indexOf(`${name}/`);
      if (at >= 0) preexisting.splice(at, 1);
    }
  }
  // Staging changes that leave no per-path trace still count.
  if (before.index !== after.index && !files.size && !refsChanged) files.set('.git/index', 'staged');

  const list = [...files].map(([p, status]) => ({ path: p, status })).sort((x, y) => (x.path < y.path ? -1 : x.path > y.path ? 1 : 0));
  commits = commits.slice(0, MAX_COMMITS);
  return {
    files: list,
    commits,
    refsChanged,
    configChanged,
    preexisting: preexisting.sort(),
    changed: !!(list.length || commits.length || refsChanged || configChanged),
  };
}

/** null when either snapshot is missing: there is no evidence to compare. */
function compare(before, after) {
  if (!before || !after) return null;
  const partial = [...new Set([before, after].flatMap((s) => (s.partial ? s.partial.split('; ') : [])))].join('; ') || null;
  return Object.assign(diffSnapshots(before, after), { partial });
}

module.exports = { snapshot, compare, gitDirs, statusText };
