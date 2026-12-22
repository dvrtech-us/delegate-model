'use strict';

const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const runs = require('../../scripts/core/runs');

const mode = (p) => fs.statSync(p).mode & 0o777;
const posix = process.platform === 'win32' && 'POSIX permissions';

function setup(t) {
  const data = fs.mkdtempSync(path.join(os.tmpdir(), 'dm-runs-'));
  t.after(() => fs.rmSync(data, { recursive: true, force: true }));
  const root = path.join(data, 'runs');
  fs.mkdirSync(root);
  const add = (name, finished = true, ageHours = 48) => {
    const dir = path.join(root, name);
    fs.mkdirSync(dir);
    if (finished) fs.writeFileSync(path.join(dir, 'envelope.json'), '{}');
    const when = new Date(Date.now() - ageHours * 3600000);
    fs.utimesSync(dir, when, when);
    return dir;
  };
  return { data, root, add, env: { CLAUDE_PLUGIN_DATA: data } };
}
const old = (i) => `2020010${i}T000000Z-grok-00000${i}`;

test('records are private', { skip: posix }, (t) => {
  const f = setup(t);
  const run = runs.createRun({ name: 'codex', env: f.env });
  runs.saveStart(run, { argv: ['a'], brief: 'b' });
  runs.saveEnd(run, { envelope: { ok: true }, text: 't' });
  assert.match(path.basename(run.dir), runs.NAME_RE);
  assert.strictEqual(path.dirname(run.dir), f.root);
  assert.strictEqual(mode(run.dir), 0o700);
  for (const n of fs.readdirSync(run.dir)) assert.strictEqual(mode(path.join(run.dir, n)), 0o600, n);
});

test('an existing --run-dir keeps its mode; a link in it is replaced, not written through', { skip: posix }, (t) => {
  const f = setup(t);
  const dir = path.join(f.data, 'mine');
  fs.mkdirSync(dir);
  fs.chmodSync(dir, 0o755);
  const victim = path.join(f.data, 'victim');
  fs.writeFileSync(victim, 'keep');
  fs.symlinkSync(victim, path.join(dir, 'raw.log'));
  const run = runs.createRun({ name: 'x', runDir: dir, env: f.env });
  assert.deepStrictEqual([run.dir, run.isDefault, mode(dir)], [dir, false, 0o755]);
  assert.strictEqual(fs.readFileSync(victim, 'utf8'), 'keep');
  assert.strictEqual(mode(run.rawLog), 0o600);
});

test('prune keeps the newest, spares unfinished recent runs and foreign names', (t) => {
  const f = setup(t);
  for (let i = 1; i <= 3; i++) f.add(old(i));
  const running = f.add(old(4), false, 1);
  const abandoned = f.add(old(5), false, 48);
  f.add(old(6));
  f.add('notes');
  f.add(`${old(1)}-copy`);
  fs.writeFileSync(path.join(f.root, old(7)), 'a file, not a folder');
  runs.prune({ isDefault: true, dir: path.join(f.root, 'current') }, Object.assign({ DELEGATE_KEEP_RUNS: '1' }, f.env));
  assert.deepStrictEqual(fs.readdirSync(f.root).sort(), [`${old(1)}-copy`, old(4), old(6), old(7), 'notes'].sort());
  assert.ok(fs.existsSync(running) && !fs.existsSync(abandoned));
});

test('prune: default is 50, bad values fall back, 0 keeps one', (t) => {
  const f = setup(t);
  for (let i = 0; i < 53; i++) f.add(`20200101T0000${String(i).padStart(2, '0')}Z-grok-000000`);
  const run = { isDefault: true, dir: '' };
  runs.prune(run, Object.assign({ DELEGATE_KEEP_RUNS: 'lots' }, f.env));
  assert.strictEqual(fs.readdirSync(f.root).length, 50);
  runs.prune(run, Object.assign({ DELEGATE_KEEP_RUNS: '0' }, f.env));
  assert.strictEqual(fs.readdirSync(f.root).length, 1);
});

test('prune never follows links and never runs for --run-dir', { skip: posix }, (t) => {
  const f = setup(t);
  const outside = path.join(f.data, 'outside');
  fs.mkdirSync(outside);
  fs.writeFileSync(path.join(outside, 'precious'), 'x');
  fs.symlinkSync(outside, path.join(f.root, old(1)));
  const a = f.add(old(2));
  fs.symlinkSync(outside, path.join(a, 'inner'));
  f.add(old(3));
  const env = Object.assign({ DELEGATE_KEEP_RUNS: '1' }, f.env);
  runs.prune({ isDefault: false, dir: '' }, env);
  assert.strictEqual(fs.readdirSync(f.root).length, 3);
  runs.prune({ isDefault: true, dir: '' }, env);
  assert.deepStrictEqual(fs.readdirSync(f.root).sort(), [old(1), old(3)]);
  assert.ok(fs.existsSync(path.join(outside, 'precious')));
  // A linked runs folder is left alone altogether.
  const linked = path.join(f.data, 'linked');
  fs.mkdirSync(linked);
  fs.symlinkSync(f.root, path.join(linked, 'runs'));
  f.add(old(4));
  runs.prune({ isDefault: true, dir: '' }, { CLAUDE_PLUGIN_DATA: linked, DELEGATE_KEEP_RUNS: '1' });
  assert.ok(fs.existsSync(path.join(f.root, old(3))));
});
