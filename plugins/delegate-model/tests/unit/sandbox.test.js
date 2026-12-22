'use strict';

const test = require('node:test');
const assert = require('node:assert');
const { spawn, spawnSync } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { resolveSandbox, wrapCommand } = require('../../scripts/core/sandbox');

const NATIVE = { native: { read: 'ro-profile', write: 'rw-profile' }, name: 'n' };
const PLAIN = { native: null, name: 'p' };
const findAll = (name) => `/fake/${name}`;
const findNone = () => null;
const probeOk = () => ({ ok: true, detail: '' });
const resolve = (over) =>
  resolveSandbox(Object.assign(
    { preset: PLAIN, mode: 'read', cwd: '/w', platform: 'linux', env: { HOME: '/h' }, findBin: findAll, probe: probeOk },
    over
  ));

test('auto prefers the native sandbox', () => {
  const r = resolve({ preset: NATIVE, mode: 'write' });
  assert.deepStrictEqual([r.ok, r.kind, r.profile, r.noNewPrivs], [true, 'native', 'rw-profile', true]);
});

test('auto falls back to bwrap, then fails closed', () => {
  assert.deepStrictEqual([resolve().kind, resolve().profile], ['bwrap', 'read-only']);
  assert.strictEqual(resolve({ mode: 'write' }).profile, 'workspace');
  for (const over of [
    { probe: () => ({ ok: false, detail: 'denied' }) },
    { findBin: findNone },
    { platform: 'darwin' },
    { platform: 'win32' },
    { env: {} },
    { requested: 'native' },
  ]) {
    const r = resolve(over);
    assert.strictEqual(r.ok, false);
    assert.strictEqual(r.error.class, 'sandbox_unavailable');
    assert.ok(r.error.message && r.error.hint);
  }
});

test('usage errors', () => {
  assert.strictEqual(resolve({ requested: 'jail' }).error.class, 'usage');
  assert.strictEqual(resolve({ mode: 'write', cwd: '/' }).error.class, 'usage');
});

test('noNewPrivs depends on setpriv, kind and platform', () => {
  const noSetpriv = (n) => (n === 'setpriv' ? null : `/fake/${n}`);
  const bw = resolve({ findBin: noSetpriv });
  assert.strictEqual(bw.noNewPrivs, true);
  assert.strictEqual(wrapCommand({ plan: bw, bin: '/b', args: [], cwd: '/usr', mode: 'read' }).file, '/fake/bwrap');
  const ext = resolve({ requested: 'external', findBin: noSetpriv });
  assert.strictEqual(ext.noNewPrivs, false);
  assert.strictEqual(ext.warnings.length, 1);
  assert.strictEqual(resolve({ preset: NATIVE, platform: 'darwin' }).noNewPrivs, false);
  assert.strictEqual(resolve({ preset: NATIVE, platform: 'win32' }).noNewPrivs, false);
});

test('wrapCommand for external and off', () => {
  const ext = resolve({ requested: 'external' });
  assert.strictEqual(ext.profile, null);
  assert.deepStrictEqual(wrapCommand({ plan: ext, bin: '/b', args: ['x'] }), {
    file: '/fake/setpriv', argv: ['--no-new-privs', '/b', 'x'],
  });
  const off = resolve({ requested: 'off' });
  assert.deepStrictEqual([off.profile, off.noNewPrivs, off.warnings.length], [null, false, 1]);
  assert.deepStrictEqual(wrapCommand({ plan: off, bin: '/b', args: ['x'] }), { file: '/b', argv: ['x'] });
});

// ---- real enforcement ------------------------------------------------------

function findSkipReason() {
  if (process.platform !== 'linux') return 'bwrap needs Linux';
  const r = resolveSandbox({ requested: 'bwrap', preset: PLAIN, mode: 'read', cwd: '/', env: process.env });
  return r.ok ? false : r.error.message;
}
const skip = findSkipReason();

/** A temporary tree: home/ (fake HOME), home/project/ (cwd). */
function fixture(t) {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'dm-sbx-')));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const home = path.join(root, 'home');
  const project = path.join(home, 'project');
  fs.mkdirSync(project, { recursive: true });
  const env = { HOME: home, PATH: process.env.PATH };
  return { root, home, project, env };
}

function write(file, content, mode) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, content, mode ? { mode } : undefined);
}

function command(f, { mode, cwd, script, bin, statePaths, protectedPaths, gitDirs, dryRun }) {
  const plan = resolveSandbox({ requested: 'bwrap', preset: PLAIN, mode, cwd, env: f.env });
  assert.ok(plan.ok, plan.error && plan.error.message);
  return wrapCommand({
    plan, cwd, mode, statePaths, protectedPaths, gitDirs, dryRun,
    bin: bin || '/bin/sh',
    args: script === undefined ? [] : ['-c', script],
  });
}

function run(f, opts) {
  const { file, argv } = command(f, opts);
  return spawnSync(file, argv, { env: f.env, encoding: 'utf8', timeout: 10000 });
}

/** True when the shell snippet succeeds inside the sandbox. */
function can(f, opts, snippet) {
  const r = run(f, Object.assign({}, opts, { script: `if ( ${snippet} ) >/dev/null 2>&1; then echo yes; else echo no; fi` }));
  assert.strictEqual(r.status, 0, r.stderr);
  return r.stdout.trim() === 'yes';
}

function git(cwd, ...args) {
  const r = spawnSync('git', ['-C', cwd, ...args], {
    encoding: 'utf8',
    env: { PATH: process.env.PATH, HOME: cwd, GIT_CONFIG_NOSYSTEM: '1' },
  });
  assert.strictEqual(r.status, 0, r.stderr);
  return r.stdout.trim();
}

function initRepo(dir) {
  fs.mkdirSync(dir, { recursive: true });
  git(dir, 'init', '-q');
  git(dir, 'config', 'user.email', 'a@example.invalid');
  git(dir, 'config', 'user.name', 'a');
  git(dir, 'commit', '-q', '--allow-empty', '-m', 'init');
}

test('read mode cannot write cwd', { skip }, (t) => {
  const f = fixture(t);
  write(path.join(f.project, 'a'), 'orig');
  const o = { mode: 'read', cwd: f.project };
  assert.ok(can(f, o, 'cat a'));
  assert.ok(!can(f, o, 'echo x > a'));
  assert.ok(!can(f, o, 'echo x > new'));
  assert.ok(!can(f, o, 'rm a'));
  assert.strictEqual(fs.readFileSync(path.join(f.project, 'a'), 'utf8'), 'orig');
  assert.ok(!fs.existsSync(path.join(f.project, 'new')));
});

test('write mode writes cwd and statePaths, nothing else on the host', { skip }, (t) => {
  const f = fixture(t);
  const state = path.join(f.home, '.codex');
  write(path.join(state, 'auth'), 'fake');
  const o = { mode: 'write', cwd: f.project, statePaths: [state, path.join(f.home, 'missing')] };
  assert.ok(can(f, o, 'echo x > new'));
  assert.ok(can(f, o, 'cat "$HOME/.codex/auth" && echo x > "$HOME/.codex/session"'));
  run(f, Object.assign({ script: 'echo x > ../sibling; echo x > /tmp/dm-private-$$' }, o));
  assert.ok(fs.existsSync(path.join(f.project, 'new')));
  assert.ok(fs.existsSync(path.join(state, 'session')));
  assert.ok(!fs.existsSync(path.join(f.home, 'sibling')));
  assert.ok(!fs.existsSync(path.join(f.home, 'missing')));
});

test('settings inside a state folder stay read-only', { skip }, (t) => {
  const f = fixture(t);
  const state = path.join(f.home, '.claude');
  write(path.join(state, 'settings.json'), '{}');
  write(path.join(state, 'hooks/h.sh'), 'orig');
  const o = {
    mode: 'write', cwd: f.project, statePaths: [state],
    protectedPaths: ['settings.json', 'hooks', 'missing.json'].map((n) => path.join(state, n)),
  };
  assert.ok(can(f, o, 'cat "$HOME/.claude/settings.json" && echo x > "$HOME/.claude/session"'));
  for (const attack of ['echo x > settings.json', 'echo x > n && mv n settings.json', 'echo x > hooks/h.sh', 'mv hooks h2']) {
    assert.ok(!can(f, o, `cd "$HOME/.claude" && ${attack}`), `should be refused: ${attack}`);
  }
  assert.ok(!fs.existsSync(path.join(state, 'missing.json')), 'no placeholder for missing settings');
});

test('credentials and other agents are hidden, even when cwd is HOME', { skip }, (t) => {
  const f = fixture(t);
  const files = ['.ssh/id', '.config/gh/hosts.yml', '.netrc', '.claude.json', '.codex/auth', '.grok/auth'];
  for (const rel of files) write(path.join(f.home, rel), 'FAKE-SECRET');
  write(path.join(f.home, 'elsewhere/key'), 'FAKE-SECRET');
  fs.symlinkSync(path.join(f.home, 'elsewhere'), path.join(f.home, '.aws'));
  write(path.join(f.home, '.gitconfig'), '[user]\n');
  write(path.join(f.home, '.codex/state/s'), 'ok');
  for (const mode of ['read', 'write']) {
    const o = { mode, cwd: f.home, statePaths: [path.join(f.home, '.codex/state'), path.join(f.home, '.grok')] };
    const r = run(f, Object.assign({
      script: 'cat .ssh/id .config/gh/hosts.yml .netrc .claude.json .codex/auth .aws/key elsewhere/key 2>/dev/null; true',
    }, o));
    assert.strictEqual(r.status, 0, r.stderr);
    // elsewhere/ is the symlink's target, so it is masked too.
    assert.strictEqual(r.stdout, '', `${mode} mode leaked`);
    assert.ok(can(f, o, 'cat .gitconfig'));
    assert.ok(can(f, o, 'cat .codex/state/s && cat .grok/auth'));
    assert.ok(!can(f, o, 'echo x > .ssh/authorized_keys'));
  }
});

test('the agent executable stays reachable inside a hidden folder, through symlinks', { skip }, (t) => {
  const f = fixture(t);
  write(path.join(f.home, '.claude/local/tool/agent'), '#!/bin/sh\necho agent-ran\n', 0o755);
  write(path.join(f.home, '.claude/secret'), 'FAKE-SECRET');
  fs.mkdirSync(path.join(f.home, '.opencode/bin'), { recursive: true });
  const link = path.join(f.home, '.opencode/bin/agent');
  fs.symlinkSync('../../.claude/local/tool/agent', link);
  const r = run(f, { mode: 'read', cwd: f.project, bin: link });
  assert.strictEqual(r.stdout, 'agent-ran\n', r.stderr);
  assert.ok(!can(f, { mode: 'read', cwd: f.project }, 'cat "$HOME/.claude/secret"'));
});

test('/run is emptied: no user bus, keyring or docker sockets', { skip }, (t) => {
  const f = fixture(t);
  const o = { mode: 'write', cwd: f.project };
  const r = run(f, Object.assign({ script: 'ls /run/user /run/docker.sock /var/run/docker.sock 2>/dev/null; true' }, o));
  assert.strictEqual(r.stdout, '', r.stderr);
  assert.ok(!can(f, o, 'echo x > /run/new'));
  if (fs.existsSync('/etc/resolv.conf')) assert.ok(can(f, o, 'test -s /etc/resolv.conf'));
});

test('write mode: git config and hooks cannot be changed, even if absent', { skip }, (t) => {
  const f = fixture(t);
  initRepo(f.project);
  const gitDir = path.join(f.project, '.git');
  for (const rel of ['hooks', 'info']) fs.rmSync(path.join(gitDir, rel), { recursive: true, force: true });
  const config = fs.readFileSync(path.join(gitDir, 'config'), 'utf8');

  command(f, { mode: 'write', cwd: f.project, gitDirs: [gitDir], script: 'true', dryRun: true });
  assert.ok(!fs.existsSync(path.join(gitDir, 'hooks')), 'dry run leaves the repository alone');

  const o = { mode: 'write', cwd: f.project, gitDirs: [gitDir] };
  for (const attack of [
    'echo x >> .git/config',
    'echo x > .git/new && mv .git/new .git/config',
    'echo x > .git/hooks/pre-commit',
    'rmdir .git/hooks',
    'mv .git/hooks .git/h2',
    'echo x > .git/info/attributes',
    'mv .git/info .git/i2',
    'echo x > .git/config.worktree',
    'mv .git .git2',
  ]) {
    assert.ok(!can(f, o, attack), `should be refused: ${attack}`);
  }
  assert.strictEqual(fs.readFileSync(path.join(gitDir, 'config'), 'utf8'), config);
  assert.ok(!fs.existsSync(path.join(gitDir, 'hooks/pre-commit')));
  assert.ok(!fs.existsSync(path.join(gitDir, 'commondir')), 'no commondir placeholder');
  assert.ok(can(f, o, 'echo x > f && git add f && git commit -qm in-sandbox'));
  assert.strictEqual(git(f.project, 'log', '-1', '--format=%s'), 'in-sandbox');
  assert.strictEqual(git(f.project, 'status', '--short'), '');
});

test('a commit works from a linked worktree; its git dirs stay guarded', { skip }, (t) => {
  const f = fixture(t);
  const main = path.join(f.root, 'main');
  const wt = path.join(f.root, 'wt');
  const other = path.join(f.root, 'other');
  initRepo(main);
  git(main, 'worktree', 'add', '-q', '-b', 'work', wt);
  git(main, 'worktree', 'add', '-q', '-b', 'other', other);
  const common = path.join(main, '.git');
  const linked = path.join(common, 'worktrees/wt');
  const o = { mode: 'write', cwd: wt, gitDirs: [linked, common] };
  const r = run(f, Object.assign({ script: 'echo x > f && git add f && git commit -qm from-worktree' }, o));
  assert.strictEqual(r.status, 0, r.stderr);
  assert.strictEqual(git(wt, 'log', '-1', '--format=%s'), 'from-worktree');
  for (const attack of [
    `echo x >> '${common}/config'`,
    `echo x > '${common}/hooks/pre-commit'`,
    `echo x > '${linked}/config.worktree'`,
    `echo /tmp > '${linked}/commondir'`,
    `echo /tmp > '${linked}/gitdir'`,
    `echo /tmp > '${common}/worktrees/other/commondir'`,
    `mv '${common}/worktrees' '${common}/w2'`,
    'echo "gitdir: /tmp/evil" > .git',
    'rm .git',
  ]) {
    assert.ok(!can(f, o, attack), `should be refused: ${attack}`);
  }
  // main/ itself only exists inside the private /tmp: a write there never reaches the host.
  run(f, Object.assign({ script: `echo x > '${main}/outside'` }, o));
  assert.ok(!fs.existsSync(path.join(main, 'outside')));
});

test('read mode sees git dirs outside cwd but cannot write them', { skip }, (t) => {
  const f = fixture(t);
  const main = path.join(f.root, 'main');
  const wt = path.join(f.root, 'wt');
  initRepo(main);
  git(main, 'worktree', 'add', '-q', '-b', 'work', wt);
  const common = path.join(main, '.git');
  const o = { mode: 'read', cwd: wt, gitDirs: [path.join(common, 'worktrees/wt'), common] };
  assert.ok(can(f, o, 'git log -1'));
  assert.ok(!can(f, o, `echo x > '${common}/new'`));
  assert.ok(!fs.existsSync(path.join(common, 'config.worktree')), 'read mode creates nothing');
});

test('stdio pipes work and killing the parent ends grandchildren', { skip }, async (t) => {
  const f = fixture(t);
  const marker = path.join(f.project, 'late');
  const { file, argv } = command(f, {
    mode: 'write', cwd: f.project, script: 'read line; echo "got $line"; (sleep 1; echo x > late) & sleep 30',
  });
  const child = spawn(file, argv, { env: f.env, stdio: 'pipe', detached: true });
  const first = new Promise((done) => child.stdout.once('data', (d) => done(String(d))));
  child.stdin.write('ping\n');
  assert.strictEqual(await first, 'got ping\n');
  const closed = new Promise((done) => child.once('close', done));
  process.kill(-child.pid, 'SIGTERM');
  await closed;
  await new Promise((done) => setTimeout(done, 1500));
  assert.ok(!fs.existsSync(marker));
});
