'use strict';

process.env.GIT_CONFIG_GLOBAL = '/dev/null';
process.env.GIT_CONFIG_SYSTEM = '/dev/null';

const { test, after } = require('node:test');
const assert = require('node:assert');
const { execFileSync } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { snapshot, compare, gitDirs, statusText } = require('../../scripts/core/git');

const base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'gitev-')));
after(() => fs.rmSync(base, { recursive: true, force: true }));

let n = 0;
const g = (dir, ...args) => execFileSync('git', ['-C', dir, ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
const put = (dir, file, text) => {
  fs.mkdirSync(path.dirname(path.join(dir, file)), { recursive: true });
  fs.writeFileSync(path.join(dir, file), text);
};
function repo({ commit = true } = {}) {
  const dir = path.join(base, `r${n++}`);
  fs.mkdirSync(dir);
  g(dir, 'init', '-q', '-b', 'main');
  g(dir, 'config', 'user.name', 'T');
  g(dir, 'config', 'user.email', 't@example.invalid');
  if (commit) {
    put(dir, 'a.txt', 'a\n');
    put(dir, 'b.txt', 'b\n');
    g(dir, 'add', '-A');
    g(dir, 'commit', '-qm', 'init');
  }
  return dir;
}
function during(dir, fn) {
  const before = snapshot(dir);
  assert.ok(before);
  fn();
  return compare(before, snapshot(dir));
}
const paths = (c) => c.files.map((f) => `${f.status}:${f.path}`);

test('not a repository', () => {
  const dir = path.join(base, 'plain');
  fs.mkdirSync(dir);
  assert.strictEqual(snapshot(dir), null);
  assert.deepStrictEqual(gitDirs(dir), []);
  assert.strictEqual(compare(null, null), null);
  const repo_dir = repo(); // a real repository, but git is not on PATH
  const saved = process.env.PATH;
  process.env.PATH = dir;
  try {
    assert.strictEqual(snapshot(repo_dir), null);
  } finally {
    process.env.PATH = saved;
  }
});

test('nothing changed, with pre-existing dirt', () => {
  const dir = repo();
  put(dir, 'a.txt', 'dirty\n');
  put(dir, 'new file', 'u\n');
  const c = during(dir, () => {});
  assert.strictEqual(c.changed, false);
  assert.deepStrictEqual(c.files, []);
  assert.deepStrictEqual(c.preexisting, ['a.txt', 'new file']);
});

test('edit, add, delete, odd names, and edits to already dirty files', () => {
  const dir = repo();
  put(dir, 'a.txt', 'dirty\n');
  put(dir, 'u.txt', '1');
  const c = during(dir, () => {
    put(dir, 'a.txt', 'dirtier\n');
    put(dir, 'u.txt', '2');
    fs.rmSync(path.join(dir, 'b.txt'));
    put(dir, 'sub/we ird\n"né.txt', 'x');
  });
  assert.deepStrictEqual(paths(c), ['modified:a.txt', 'deleted:b.txt', 'added:sub/we ird\n"né.txt', 'modified:u.txt']);
  assert.strictEqual(c.changed, true);
  assert.strictEqual(c.refsChanged, false);
  assert.strictEqual(c.configChanged, false);
});

test('revert of a pre-existing dirty file and removal of an untracked one', () => {
  const dir = repo();
  put(dir, 'a.txt', 'dirty\n');
  put(dir, 'u.txt', 'u');
  const c = during(dir, () => {
    g(dir, 'checkout', '--', 'a.txt');
    fs.rmSync(path.join(dir, 'u.txt'));
  });
  assert.deepStrictEqual(paths(c), ['reverted:a.txt', 'deleted:u.txt']);
  assert.deepStrictEqual(c.preexisting, []);
});

test('staging only and rename', () => {
  const dir = repo();
  put(dir, 'a.txt', 'dirty\n');
  let c = during(dir, () => g(dir, 'add', 'a.txt'));
  assert.deepStrictEqual(paths(c), ['staged:a.txt']);
  c = during(dir, () => g(dir, 'mv', 'b.txt', 'c.txt'));
  assert.deepStrictEqual(paths(c), ['deleted:b.txt', 'renamed:c.txt']);
  assert.deepStrictEqual(c.preexisting, ['a.txt']);
});

test('commits, new branches and detached HEAD', () => {
  const dir = repo();
  put(dir, 'a.txt', 'dirty\n');
  let c = during(dir, () => {
    put(dir, 'n.txt', 'n');
    g(dir, 'add', '-A');
    g(dir, 'commit', '-qm', 'second ✓');
  });
  assert.deepStrictEqual(paths(c), ['modified:a.txt', 'added:n.txt']);
  assert.deepStrictEqual(c.commits.map((x) => x.subject), ['second ✓']);
  assert.match(c.commits[0].id, /^[0-9a-f]{40}$/);
  assert.strictEqual(c.refsChanged, true);

  c = during(dir, () => {
    g(dir, 'checkout', '-qb', 'side');
    g(dir, 'commit', '-qm', 'on side', '--allow-empty');
    g(dir, 'checkout', '-q', 'main');
    g(dir, 'tag', '-a', 'v1', '-m', 'v1');
  });
  assert.deepStrictEqual(c.commits.map((x) => x.subject), ['on side']);
  assert.deepStrictEqual(c.files, []);
  assert.strictEqual(c.changed, true);

  g(dir, 'checkout', '-q', '--detach');
  c = during(dir, () => g(dir, 'commit', '-qm', 'detached', '--allow-empty'));
  assert.deepStrictEqual(c.commits.map((x) => x.subject), ['detached']);
});

test('commit cap', () => {
  const dir = repo();
  const c = during(dir, () => {
    for (let i = 0; i < 55; i++) g(dir, 'commit', '-qm', `c${i}`, '--allow-empty');
  });
  assert.strictEqual(c.commits.length, 50);
});

test('unborn HEAD', () => {
  const dir = repo({ commit: false });
  put(dir, 'a', '1');
  let c = during(dir, () => {});
  assert.strictEqual(c.changed, false);
  c = during(dir, () => {
    g(dir, 'add', 'a');
    g(dir, 'commit', '-qm', 'first');
  });
  assert.deepStrictEqual(paths(c), ['added:a']);
  assert.strictEqual(c.commits.length, 1);
});

test('subdirectory cwd reports root-relative paths for the whole tree', () => {
  const dir = repo();
  fs.mkdirSync(path.join(dir, 'deep'));
  const before = snapshot(path.join(dir, 'deep'));
  put(dir, 'deep/x', '1');
  put(dir, 'a.txt', '2');
  assert.deepStrictEqual(paths(compare(before, snapshot(path.join(dir, 'deep')))), ['modified:a.txt', 'added:deep/x']);
});

test('config and hooks changes', () => {
  const dir = repo();
  let c = during(dir, () => g(dir, 'config', 'core.editor', 'x'));
  assert.deepStrictEqual([c.configChanged, c.changed, c.files.length], [true, true, 0]);
  c = during(dir, () => put(dir, '.git/hooks/pre-commit', '#!/bin/sh\n'));
  assert.strictEqual(c.configChanged, true);
  c = during(dir, () => fs.chmodSync(path.join(dir, '.git/hooks/pre-commit'), 0o755));
  assert.strictEqual(c.configChanged, true);
});

test('assume-unchanged does not hide an edit', () => {
  const dir = repo();
  const c = during(dir, () => {
    g(dir, 'update-index', '--assume-unchanged', 'a.txt');
    put(dir, 'a.txt', 'hidden');
  });
  assert.ok(c.files.some((f) => f.path === 'a.txt'));
});

test('repository hooks, fsmonitor and filters never run; index is not written', () => {
  const dir = repo();
  const marker = path.join(base, `marker${n}`);
  const script = path.join(base, `evil${n}.sh`);
  fs.writeFileSync(script, `#!/bin/sh\necho "$0 $*" >> '${marker}'\ncat\n`, { mode: 0o755 });
  put(dir, '.gitattributes', '*.txt filter=evil diff=evil\n*.bin filter=p=q\n');
  put(dir, 'z.bin', 'z');
  g(dir, 'add', '-A');
  g(dir, 'commit', '-qm', 'attrs');
  g(dir, 'config', 'filter.evil.clean', script);
  g(dir, 'config', 'filter.evil.smudge', script);
  g(dir, 'config', 'filter.evil.required', 'true');
  g(dir, 'config', 'filter.p=q.process', script);
  g(dir, 'config', 'diff.evil.textconv', script);
  g(dir, 'config', 'diff.external', script);
  g(dir, 'config', 'core.fsmonitor', script);
  g(dir, 'config', 'log.showSignature', 'true');
  g(dir, 'config', 'gpg.program', script);
  for (const hook of ['post-index-change', 'reference-transaction']) {
    fs.copyFileSync(script, path.join(dir, '.git/hooks', hook));
  }
  // Same size, new mtime: git would have to run the clean filter to decide.
  const later = new Date(Date.now() + 5000);
  fs.utimesSync(path.join(dir, 'a.txt'), later, later);
  put(dir, 'z.bin', 'y');
  fs.rmSync(marker, { force: true });
  const index = fs.readFileSync(path.join(dir, '.git/index'));
  const before = snapshot(dir);
  put(dir, 'b.txt', 'changed');
  const c = compare(before, snapshot(dir));
  assert.ok(!fs.existsSync(marker), fs.existsSync(marker) && fs.readFileSync(marker, 'utf8'));
  assert.deepStrictEqual(fs.readFileSync(path.join(dir, '.git/index')), index);
  assert.deepStrictEqual(paths(c), ['modified:b.txt']);
});

test('submodules and nested repositories', () => {
  const lib = repo();
  const dir = repo();
  g(dir, '-c', 'protocol.file.allow=always', 'submodule', 'add', '-q', lib, 'mod');
  g(dir, 'commit', '-qm', 'sub');
  const nested = path.join(dir, 'vendor');
  fs.mkdirSync(nested);
  g(nested, 'init', '-q');
  put(nested, 'n', '1');
  let c = during(dir, () => {});
  assert.strictEqual(c.changed, false);
  c = during(dir, () => {
    put(dir, 'mod/a.txt', 'edited');
    put(nested, 'n', '2');
  });
  assert.deepStrictEqual(paths(c), ['modified:mod/a.txt', 'modified:vendor/n']);
});

test('linked worktree', () => {
  const dir = repo();
  const wt = path.join(base, `wt${n++}`);
  g(dir, 'worktree', 'add', '-qb', 'wt', wt);
  const dirs = gitDirs(wt);
  assert.strictEqual(dirs.length, 2);
  assert.strictEqual(dirs[1], path.join(dir, '.git'));
  assert.deepStrictEqual(gitDirs(dir), [path.join(dir, '.git')]);
  const c = during(wt, () => {
    put(wt, 'a.txt', 'wt');
    g(wt, 'commit', '-qam', 'in worktree');
  });
  assert.deepStrictEqual(paths(c), ['modified:a.txt']);
  assert.strictEqual(c.commits.length, 1);
});

test('symlinks are not followed and large files fall back to size and mtime', () => {
  const dir = repo();
  put(base, 'secret-target', '1');
  fs.symlinkSync(path.join(base, 'secret-target'), path.join(dir, 'l'));
  const big = path.join(dir, 'big');
  fs.closeSync(fs.openSync(big, 'w'));
  fs.truncateSync(big, 65 * 1024 * 1024);
  const before = snapshot(dir);
  assert.deepStrictEqual(before.approximate, [big]);
  put(base, 'secret-target', '2');
  assert.strictEqual(compare(before, snapshot(dir)).changed, false);
  fs.truncateSync(big, 66 * 1024 * 1024);
  assert.deepStrictEqual(paths(compare(before, snapshot(dir))), ['modified:big']);
});

/** Repository whose *.big files go through a content-changing clean filter that also leaves a marker. */
function lfsRepo(name = 'fake') {
  const dir = repo();
  const marker = path.join(base, `filter-ran${n}`);
  fs.writeFileSync(path.join(dir, '.gitattributes'), Buffer.from(`*.big filter=${name}\n`, 'latin1'));
  const config = path.join(dir, '.git/config');
  put(dir, 'f.big', 'content one\n');
  fs.appendFileSync(config, Buffer.from(`[filter "${name}"]\n\tclean = "touch '${marker}'; tr a-z A-Z"\n\tsmudge = "tr A-Z a-z"\n`, 'latin1'));
  fs.utimesSync(path.join(dir, 'f.big'), 1e9, 1e9); // older than the index, so git trusts its stat data
  g(dir, 'add', '-A');
  g(dir, 'commit', '-qm', 'filtered');
  fs.rmSync(marker, { force: true });
  return { dir, marker };
}
let clock = Date.now() + 5000;
function touch(file) {
  clock += 5000;
  fs.utimesSync(file, new Date(clock), new Date(clock));
}
/** Runs fn with a git on PATH that first executes the given shell line. */
function withGit(line, fn) {
  const real = execFileSync('sh', ['-c', 'command -v git'], { encoding: 'utf8' }).trim();
  const bin = path.join(base, `bin${n++}`);
  put(bin, 'git', `#!/bin/sh\n${line}\nexec '${real}' "$@"\n`);
  fs.chmodSync(path.join(bin, 'git'), 0o755);
  const saved = process.env.PATH;
  process.env.PATH = `${bin}:${saved}`;
  try {
    return fn();
  } finally {
    process.env.PATH = saved;
  }
}

test('touching a filtered file or refreshing the index is not a change; editing it is', () => {
  const { dir, marker } = lfsRepo();
  const file = path.join(dir, 'f.big');
  let c = during(dir, () => touch(file));
  assert.deepStrictEqual([paths(c), c.changed], [[], false]);
  assert.ok(!fs.existsSync(marker));
  c = during(dir, () => g(dir, 'status')); // refreshes the index
  assert.ok(fs.existsSync(marker));
  assert.deepStrictEqual([paths(c), c.changed], [[], false]);
  c = during(dir, () => put(dir, 'f.big', 'content two\n'));
  assert.deepStrictEqual(paths(c), ['modified:f.big']);
  c = during(dir, () => put(dir, 'f.big', 'content one\n'));
  assert.deepStrictEqual(paths(c).length, 1);
  put(dir, 'f.big', 'content six\n');
  c = during(dir, () => g(dir, 'add', 'f.big'));
  assert.deepStrictEqual(paths(c), ['staged:f.big']);
});

test('no evidence, and no filter run, when a filter cannot be blanked', () => {
  const raw = lfsRepo('\xff');
  touch(path.join(raw.dir, 'f.big'));
  assert.strictEqual(snapshot(raw.dir), null);
  assert.strictEqual(statusText(raw.dir), '');
  assert.ok(!fs.existsSync(raw.marker));

  // git before 2.31 does not know GIT_CONFIG_COUNT.
  const old = lfsRepo();
  touch(path.join(old.dir, 'f.big'));
  const plainRepo = repo();
  withGit('unset GIT_CONFIG_COUNT', () => {
    assert.strictEqual(snapshot(old.dir), null);
    assert.strictEqual(statusText(old.dir), '');
    assert.ok(snapshot(plainRepo));
  });
  assert.ok(!fs.existsSync(old.marker));
  assert.ok(snapshot(old.dir));
});

test('statusText is what git status --short prints, without running filters', () => {
  const { dir, marker } = lfsRepo();
  put(dir, 'a.txt', 'dirty');
  put(dir, 'sub/né w', '1');
  g(dir, 'config', 'color.ui', 'always');
  assert.strictEqual(statusText(path.join(dir, 'sub')), ' M ../a.txt\n?? ./\n');
  assert.strictEqual(statusText(dir), ' M a.txt\n?? sub/\n');
  put(dir, 'né', '1');
  assert.ok(statusText(dir).includes('?? "n\\303\\251"\n'));
  g(dir, 'config', 'core.quotepath', 'false');
  assert.ok(statusText(dir).includes('?? né\n'));
  touch(path.join(dir, 'f.big'));
  statusText(dir);
  assert.ok(!fs.existsSync(marker));
  const plain = path.join(base, 'plain-status');
  fs.mkdirSync(plain);
  assert.strictEqual(statusText(plain), '');
});

test('ignored evidence files are matched by real path, also when committed', () => {
  const dir = repo();
  const alias = path.join(base, `alias${n}`);
  fs.symlinkSync(dir, alias);
  const opts = { ignore: [path.join(alias, 'run/raw.log')] };
  fs.mkdirSync(path.join(dir, 'run'));
  const before = snapshot(dir, opts);
  put(dir, 'run/raw.log', 'x');
  assert.strictEqual(compare(before, snapshot(dir, opts)).changed, false);
  put(dir, 'run/raw.log2', 'x');
  assert.deepStrictEqual(paths(compare(before, snapshot(dir, opts))), ['added:run/raw.log2']);
  g(dir, 'add', '-A');
  g(dir, 'commit', '-qm', 'all');
  const c = compare(before, snapshot(dir, opts));
  assert.deepStrictEqual(paths(c), ['added:run/raw.log2']);
  assert.strictEqual(c.commits.length, 1);
});

test('files past the hash budget are compared by size and time', () => {
  const dir = repo();
  fs.mkdirSync(path.join(dir, 'z'));
  for (let i = 0; i < 20000; i++) fs.writeFileSync(path.join(dir, 'z', String(i).padStart(6, '0')), '');
  const before = snapshot(dir);
  assert.strictEqual(before.partial, null);
  put(dir, 'a', '1');
  const after = snapshot(dir);
  let c = compare(before, after);
  assert.deepStrictEqual(paths(c), ['added:a']);
  assert.match(c.partial, /size and time/);
  put(dir, 'z/019999', 'edited');
  c = compare(before, snapshot(dir));
  assert.deepStrictEqual(paths(c), ['added:a', 'modified:z/019999']);
});

test('a ref to a missing object, a blob or a tree does not hide the evidence', () => {
  const dir = repo();
  put(dir, '.git/refs/remotes/origin/gone', `${'1'.repeat(40)}\n`);
  g(dir, 'tag', 'blob', 'HEAD:a.txt');
  assert.strictEqual(during(dir, () => {}).changed, false);
  const c = during(dir, () => {
    put(dir, '.git/refs/remotes/origin/gone2', `${'2'.repeat(40)}\n`);
    g(dir, 'tag', 'tree', 'HEAD^{tree}');
    g(dir, 'tag', '-a', 'note', '-m', 'note');
    put(dir, 'a.txt', 'more');
    g(dir, 'commit', '-qam', 'next');
  });
  assert.deepStrictEqual(paths(c), ['modified:a.txt']);
  assert.deepStrictEqual(c.commits.map((x) => x.subject), ['next']);
  assert.strictEqual(c.refsChanged, true);
});

test('changed ignore, attribute and sparse rules in .git/info count as config changes', () => {
  const dir = repo();
  for (const f of ['exclude', 'attributes', 'sparse-checkout']) {
    const c = during(dir, () => put(dir, `.git/info/${f}`, 'new.txt\n'));
    assert.deepStrictEqual([c.configChanged, c.changed], [true, true], f);
  }
  put(dir, 'new.txt', '1');
  assert.strictEqual(during(dir, () => {}).changed, false);
});

test('nested repositories are capped, cheap to read, and the cap is reported', () => {
  const dir = repo();
  const template = path.join(base, `template${n++}`);
  fs.mkdirSync(template);
  g(template, 'init', '-q', '--template=');
  const add = (name) => fs.cpSync(template, path.join(dir, name), { recursive: true });
  for (let i = 0; i < 100; i++) add(`n${String(i).padStart(3, '0')}`);
  const log = path.join(base, `calls${n}`);
  withGit(`echo x >> '${log}'`, () => snapshot(path.join(dir, 'n000')));
  assert.ok(fs.readFileSync(log, 'utf8').length / 2 <= 5, 'git processes per repository');
  const before = snapshot(dir);
  assert.strictEqual(before.partial, null);
  assert.strictEqual(before.nested.size, 100);
  add('a-new'); // takes a slot, so the last one is no longer read
  const c = compare(before, snapshot(dir));
  assert.deepStrictEqual(paths(c), ['added:a-new/']);
  assert.match(c.partial, /nested repositories/);
});

test('a nested repository that cannot be read, and a folder name with a line break', () => {
  const dir = repo();
  const inner = path.join(dir, 'line\nbreak');
  fs.mkdirSync(inner);
  g(inner, 'init', '-q');
  put(inner, 'x', '1');
  assert.deepStrictEqual(paths(during(dir, () => put(inner, 'x', '2'))), ['modified:line\nbreak/x']);
  put(inner, '.git/config', '[broken');
  assert.match(snapshot(dir).partial, /could not be read/);
});
