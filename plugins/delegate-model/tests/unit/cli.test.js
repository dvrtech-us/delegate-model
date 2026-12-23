'use strict';

const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');

process.setMaxListeners(0);
const LIB = require.resolve('../../scripts/lib');
const CLI = require.resolve('../../scripts/core/cli');

/**
 * A usage error prints an envelope and exits, once per process. Load the modules afresh for each call and catch both.
 * Returns {opts} or {code, envelope}.
 */
function parse(argv, env = {}) {
  delete require.cache[LIB];
  delete require.cache[CLI];
  const { parse: fn } = require(CLI);
  const { exit } = process;
  const { writeSync } = fs;
  let out = '';
  let code = null;
  process.exit = (c) => {
    code = c;
    throw new Error('exit');
  };
  fs.writeSync = (fd, buf, at) => ((out += buf.toString('utf8', at)), buf.length - at);
  try {
    return { opts: fn(argv, env) };
  } catch (err) {
    if (code === null) throw err;
    return { code, envelope: JSON.parse(out) };
  } finally {
    process.exit = exit;
    fs.writeSync = writeSync;
  }
}
function usage(argv, env, pattern) {
  const r = parse(argv, env);
  assert.strictEqual(r.code, 2, `accepted: ${argv.join(' ')}`);
  assert.strictEqual(r.envelope.error.class, 'usage');
  if (pattern) assert.match(r.envelope.error.message, pattern);
  return r.envelope;
}
const BASE = ['grok', '--mode', 'read', '--cwd', '/w'];

test('options in both forms', () => {
  const { opts } = parse(['codex', '--mode=write', '--cwd=/w', '--model', 'm', '--session=s', '--timeout', '5', '--sandbox=bwrap', '--pass-env', 'A', '--pass-env=B', '--run-dir', '/r', '--dry-run', '--', 'do', 'it']);
  assert.deepStrictEqual(
    [opts.backend, opts.mode, opts.cwd, opts.model, opts.session, opts.timeout, opts.sandbox, opts.passEnv, opts.runDir, opts.dryRun, opts.brief],
    ['codex', 'write', '/w', 'm', 's', 5, 'bwrap', ['A', 'B'], '/r', true, 'do it']
  );
});

test('sandbox: default, environment, flag wins', () => {
  assert.strictEqual(parse(BASE).opts.sandbox, 'auto');
  assert.strictEqual(parse(BASE, { DELEGATE_SANDBOX: 'external' }).opts.sandbox, 'external');
  assert.strictEqual(parse(BASE.concat('--sandbox', 'native'), { DELEGATE_SANDBOX: 'off' }).opts.sandbox, 'native');
  usage(BASE, { DELEGATE_SANDBOX: 'none' });
  usage(BASE.concat('--sandbox', 'none'));
});

test('custom, doctor and agents', () => {
  const c = parse(['custom', '--agent', 'x "a b"', '--mode', 'read', '--cwd', '/w']).opts;
  assert.deepStrictEqual([c.backend, c.preset.bin, c.preset.args({})], ['acp', 'x', ['a b']]);
  const d = parse(['doctor', 'claude', '--cwd', '/w']).opts;
  assert.deepStrictEqual([d.command, d.mode, d.backend], ['doctor', 'read', 'claude']);
  assert.deepStrictEqual([parse(['agents']).opts.json, parse(['agents', '--json']).opts.json], [false, true]);
  usage(['agents', '--yaml']);
  usage(['doctor']);
  usage(['doctor', 'grok', '--cwd', '/w', '--worktree', 'x']);
  usage(['custom', '--mode', 'read', '--cwd', '/w'], {}, /--agent/);
  usage(BASE.concat('--agent', 'x'), {}, /custom/);
});

test('required and malformed values', () => {
  for (const argv of [
    [],
    ['--help'],
    ['grok', '--cwd', '/w'],
    ['grok', '--mode', 'edit', '--cwd', '/w'],
    ['grok', '--mode', 'read'],
    ['grok', '--mode', 'read', '--cwd', 'rel'],
    ['nope', '--mode', 'read', '--cwd', '/w'],
    BASE.concat('--timeout', '0'),
    BASE.concat('--timeout', 'soon'),
    BASE.concat('--model'),
    BASE.concat('--model='),
    BASE.concat('--nope'),
    BASE.concat('a', '--', 'b'),
  ]) usage(argv);
});

test('--max-turns explains itself', () => {
  usage(BASE.concat('--max-turns', '3'), {}, /no turn limit.*--timeout/);
});

test('--pass-env takes a name, and a value is never echoed', () => {
  const e = usage(BASE.concat('--pass-env', 'TOKEN=hunter2'));
  assert.doesNotMatch(JSON.stringify(e), /hunter2/);
});

test('--brief-file', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dm-cli-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, 'b');
  fs.writeFileSync(file, 'plan\n');
  assert.strictEqual(parse(BASE.concat('--brief-file', file)).opts.brief, 'plan\n');
  usage(BASE.concat('--brief-file', file, '--', 'x'));
  usage(BASE.concat('--brief-file', file, 'x'));
  usage(BASE.concat('--brief-file', file, '--'));
  usage(BASE.concat('--brief-file', path.join(dir, 'missing')), {}, /cannot read/);
});

test('--worktree names', () => {
  assert.strictEqual(parse(BASE.concat('--worktree', 'n')).opts.worktreeName, 'n');
  assert.strictEqual(parse(BASE.concat('--worktree=n')).opts.worktreeName, 'n');
  assert.match(parse(BASE.concat('--worktree')).opts.worktreeName, /^t[0-9a-f]{6}$/);
  for (const bad of ['a/b', '..', 'a\\b']) usage(BASE.concat(`--worktree=${bad}`));
  usage(BASE.concat('--worktree', 'n'), { DELEGATE_NO_WORKTREE: '1' }, /DELEGATE_NO_WORKTREE/);
});

test('forbidden --extra-args, for every preset and both forms', () => {
  const cases = {
    grok: ['--sandbox=off', '--sandbox off', '--always-approve', '--allow Bash', '--add-dir=/', '--agents x'],
    codex: ['-c a=b', '--config=a=b', '--sandbox danger-full-access', '--ask-for-approval=never', '-csandbox_mode=x'],
    claude: ['--dangerously-skip-permissions', '--permission-mode bypassPermissions', '--permission-mode=plan'],
    opencode: ['--mdns', '--cors=*', '--port 80', '--yolo'],
    gemini: ['--approval-mode=yolo', '--approval-mode yolo', '--yolo'],
    copilot: ['--allow-all-tools', '--allow-all-paths'],
  };
  for (const [name, extras] of Object.entries(cases)) {
    for (const extra of extras) usage([name, '--mode', 'write', '--cwd', '/w', '--extra-args', extra], {}, /extra-args/);
  }
  usage(['custom', '--agent', 'x', '--mode', 'read', '--cwd', '/w', '--extra-args=--no-sandbox'], {}, /extra-args/);
  assert.deepStrictEqual(parse(BASE.concat('--extra-args', '--verbose --log "a b"')).opts.extraArgs, ['--verbose', '--log', 'a b']);
});

// ---- program lookup and launch (lib.js), carried over from 1.0 ----

const lib = require('../../scripts/lib');
const DEFAULT_EXT = ['.COM', '.EXE', '.BAT', '.CMD'];

test('parsePathext: default, order and case kept, scripts dropped', () => {
  for (const unset of [null, '', '.JS;.VBS']) assert.deepStrictEqual(lib.parsePathext(unset), DEFAULT_EXT, String(unset));
  assert.deepStrictEqual(lib.parsePathext('.exe;.cmd'), ['.exe', '.cmd']);
  assert.deepStrictEqual(lib.parsePathext('.EXE;.JS;.VBS;.CMD'), ['.EXE', '.CMD']);
  assert.deepStrictEqual(lib.parsePathext('exe;cmd'), ['.exe', '.cmd']);
});

test('namesToTry and looksLikePath', () => {
  assert.deepStrictEqual(lib.namesToTry('codex', 'darwin'), ['codex']);
  assert.deepStrictEqual(lib.namesToTry('codex', 'win32', '.EXE;.CMD'), ['codex.EXE', 'codex.CMD']);
  assert.deepStrictEqual(lib.namesToTry('codex.exe', 'win32', '.COM;.EXE'), ['codex.exe']);
  assert.deepStrictEqual(lib.namesToTry('.codex', 'win32', '.EXE'), ['.codex.EXE']);
  assert.deepStrictEqual(['.codex', './codex', '.\\codex', 'codex'].map(lib.looksLikePath), [false, true, true, false]);
});

test('programs beside the running node are found, as npm i -g puts them there', () => {
  const name = path.basename(process.execPath);
  assert.strictEqual(lib.findBinary(name, { env: { PATH: '' }, extraDirs: [lib.EXTRA_BIN_DIRS.at(-1)] }), process.execPath);
});

test('findBinary: PATHEXT on win32, the execute bit elsewhere', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dm-bin-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const put = (n) => fs.writeFileSync(path.join(dir, n), 'x', { mode: 0o644 });
  const win = (name, PATHEXT = '.exe;.cmd') => lib.findBinary(name, { platform: 'win32', env: { PATH: dir, PATHEXT }, extraDirs: [] });
  const posix = () => lib.findBinary('codex', { platform: 'linux', env: { PATH: dir }, extraDirs: [] });
  put('codex');
  assert.strictEqual(win('codex'), null);
  if (process.platform !== 'win32') assert.strictEqual(posix(), null);
  put('codex.exe');
  put('grok.cmd');
  put('opencode.js');
  put('.codex.exe');
  assert.strictEqual(win('codex'), path.join(dir, 'codex.exe'));
  assert.strictEqual(win('grok'), path.join(dir, 'grok.cmd'));
  assert.strictEqual(win('.codex'), path.join(dir, '.codex.exe'));
  assert.strictEqual(win('opencode', '.JS;.EXE'), null);
  fs.chmodSync(path.join(dir, 'codex'), 0o755);
  assert.strictEqual(posix(), path.join(dir, 'codex'));
});

test('spawnFileArgs: only .cmd and .bat go through ComSpec, never a shell', () => {
  assert.deepStrictEqual(lib.spawnFileArgs('codex', ['-p'], { platform: 'darwin' }), { file: 'codex', argv: ['-p'], spawnOpts: {} });
  assert.deepStrictEqual(lib.spawnFileArgs('C:\\npm\\codex.exe', ['-p'], { platform: 'win32' }), { file: 'C:\\npm\\codex.exe', argv: ['-p'], spawnOpts: {} });
  const cmd = lib.spawnFileArgs('C:\\npm\\codex.cmd', ['-p', 'hi there'], { platform: 'win32', env: { ComSpec: 'cmd.exe' } });
  assert.deepStrictEqual(cmd, {
    file: 'cmd.exe',
    argv: ['/d', '/s', '/c', '""C:\\npm\\codex.cmd" "-p" "hi there""'],
    spawnOpts: { windowsVerbatimArguments: true },
  });
  assert.strictEqual(lib.quoteCmdArg('a%b"c'), '"a%%b""c"');
});
